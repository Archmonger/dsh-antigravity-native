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
 * @module dsh-antigravity-agent/socket-server
 */

import { createServer } from 'node:net'
import { mkdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { SERVER_NAME, shortName } from './tools.js'

/**
 * A minimal MCP transport over a duplex stream with newline-delimited JSON,
 * the same framing the SDK's stdio transport uses.
 */
class SocketTransport {
  /** @param {import('node:stream').Duplex} stream */
  constructor(stream) {
    this.stream = stream
    this.buffer = ''
    this.pending = Promise.resolve()
  }

  async start() {
    this.stream.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8')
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
    })
    this.stream.on('close', () => this.onclose?.())
    this.stream.on('error', (error) => this.onerror?.(error))
  }

  async send(message) {
    const text = JSON.stringify(message) + '\n'
    // Respect backpressure: a large tool result must not be dropped.
    this.pending = this.pending.then(
      () =>
        new Promise((resolve, reject) => {
          this.stream.write(text, (error) => (error ? reject(error) : resolve()))
        }),
    )
    return this.pending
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
  constructor(socketPath, toolsProvider, pending) {
    this.socketPath = socketPath
    this.toolsProvider = toolsProvider
    this.pending = pending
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
      const byShort = new Map(tools.map((tool) => [shortName(tool.name), tool.name]))
      const name = byShort.get(request.params.name)
      if (name === undefined) throw new Error(`Harness does not offer tool "${request.params.name}"`)
      return this.pending.call(name)
    })
    mcp.connect(new SocketTransport(socket)).catch(() => {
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