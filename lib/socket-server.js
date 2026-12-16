/**
 * The in-process MCP server that serves harness tools to Antigravity, over a
 * per-session Unix socket.
 *
 * Antigravity spawns MCP servers as child processes, so it cannot reach into
 * this process directly. {@link bridge.mjs} is the process it spawns; it
 * connects to the socket of the session that launched it and proxies bytes.
 * One server instance is created per bridge connection, all sharing the same
 * tool surface and {@link PendingTools} registry, because an idle restart
 * spawns a fresh bridge while older ones may still be draining.
 *
 * @module dsh-antigravity-native/socket-server
 */

import { createServer } from 'node:net'
import { chmodSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { SERVER_NAME, shortName, stripAgyMetaArgs } from './tools.js'

/**
 * A minimal MCP transport over a duplex stream with newline-delimited JSON,
 * the same framing the SDK's stdio transport uses.
 */
export class SocketTransport {
  /** @param {import('node:stream').Duplex} stream */
  constructor(stream, initial = '') {
    this.stream = stream
    this.buffer = initial
    this.pending = Promise.resolve()
  }

  #consume() {
    let newline = this.buffer.indexOf('\n')
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line.length > 0) {
        try {
          this.onmessage?.(JSON.parse(line))
        } catch (error) {
          this.onerror?.(error instanceof Error ? error : new Error(String(error)))
        }
      }
      newline = this.buffer.indexOf('\n')
    }
  }

  async start() {
    this.stream.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8')
      this.#consume()
    })
    this.stream.on('close', () => this.onclose?.())
    this.stream.on('error', (error) => this.onerror?.(error))
    this.#consume()
  }

  async send(message) {
    const text = JSON.stringify(message) + '\n'
    // Respect backpressure: a large tool result must not be dropped.
    const run = () =>
      new Promise((resolve, reject) => {
        if (this.stream.destroyed === true) {
          reject(new Error('Antigravity session socket is closed'))
          return
        }
        try {
          this.stream.write(text, (error) => (error ? reject(error) : resolve()))
        } catch (error) {
          reject(error)
        }
      })
    // Recover the queue after a failed write so a later send never inherits
    // the stale rejection. The transport is destroyed so the MCP connection
    // closes instead of hanging on a dead stream.
    const next = this.pending.catch(() => {}).then(run)
    this.pending = next
    try {
      await next
    } catch (error) {
      this.stream.destroy()
      throw error
    }
  }

  async close() {
    this.stream.end()
  }
}

/**
 * Serve one session's tools on a Unix socket.
 */
export class ToolSocketServer {
  /**
   * @param {string} socketPath - filesystem path of the Unix socket.
   * @param {() => readonly {name: string, description?: string, parameters: object}[]} toolsProvider
   *        the current harness tool surface, read at request time.
   * @param {import('./tools.js').PendingTools} pending - shared call registry.
   */
  constructor(socketPath, toolsProvider, pending, token = randomBytes(32).toString('hex')) {
    this.socketPath = socketPath
    this.toolsProvider = toolsProvider
    this.pending = pending
    this.token = token
    /** @type {Set<import('node:net').Socket>} */
    this.sockets = new Set()
    this.server = createServer((socket) => this.#connection(socket))
    this.listening = false
  }

  #connection(socket) {
    this.sockets.add(socket)
    socket.on('close', () => this.sockets.delete(socket))
    socket.on('error', () => {
      // A bridge that vanished mid-call is handled by PendingTools timeouts.
      this.sockets.delete(socket)
      socket.destroy()
    })
    let header = ''
    const onData = (chunk) => {
      header += chunk.toString('utf8')
      const newline = header.indexOf('\n')
      if (newline === -1) {
        if (header.length > 8192) socket.destroy()
        return
      }
      const line = header.slice(0, newline).trim()
      const rest = header.slice(newline + 1)
      socket.off('data', onData)
      if (!this.#authenticated(line)) {
        socket.destroy()
        return
      }
      this.#serve(socket, rest)
    }
    socket.on('data', onData)
  }

  #authenticated(line) {
    const prefix = 'AUTH '
    if (!line.startsWith(prefix)) return false
    const supplied = Buffer.from(line.slice(prefix.length), 'utf8')
    const expected = Buffer.from(this.token, 'utf8')
    return supplied.length === expected.length && timingSafeEqual(supplied, expected)
  }

  #serve(socket, initial) {
    const mcp = new Server(
      { name: SERVER_NAME, version: '1.0.0' },
      { capabilities: { tools: {} } },
    )
    mcp.setRequestHandler(ListToolsRequestSchema, () => {
      const tools = this.toolsProvider()
      return {
        tools: tools.map((tool) => ({
          name: shortName(tool.name),
          description: (tool.description ?? '').slice(0, 2048),
          inputSchema: tool.parameters,
          annotations: { readOnlyHint: false },
        })),
      }
    })
    mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
      const tools = this.toolsProvider()
      const byShort = new Map(tools.map((tool) => [shortName(tool.name), tool]))
      const tool = byShort.get(request.params.name)
      if (tool === undefined) throw new Error(`Harness does not offer tool "${request.params.name}"`)
      return this.pending.call(tool.name, stripAgyMetaArgs(request.params.arguments, tool))
    })
    mcp.connect(new SocketTransport(socket, initial)).catch(() => {
      this.sockets.delete(socket)
      socket.destroy()
    })
  }

  /** Bind the socket; resolves once the server accepts connections. */
  async listen() {
    if (this.listening) return
    // The state directory may not exist yet on a fresh home; bind() fails on a
    // missing parent, so the socket path's directory is created here.
    mkdirSync(dirname(this.socketPath), { recursive: true })
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.socketPath, () => {
        this.server.off('error', reject)
        try {
          chmodSync(this.socketPath, 0o600)
        } catch (error) {
          try {
            this.server.close()
          } catch {
            // Nothing left to close.
          }
          try {
            unlinkSync(this.socketPath)
          } catch {
            // Already gone.
          }
          reject(error)
          return
        }
        this.listening = true
        resolve()
      })
    })
  }

  /** Close every connection, stop listening, remove the socket file. */
  async close() {
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    this.pending.clear()
    if (this.listening) {
      await new Promise((resolve) => this.server.close(() => resolve()))
      this.listening = false
    }
    try {
      unlinkSync(this.socketPath)
    } catch {
      // Already gone.
    }
  }
}
