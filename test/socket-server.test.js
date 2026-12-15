/** Round-trip tests for the in-process MCP server over a Unix socket. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { connect } from 'node:net'
import { mkdtempSync, rmSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SocketTransport as ServerTransport, ToolSocketServer } from '../lib/socket-server.js'
import { PendingTools } from '../lib/tools.js'

const TOOLS = [
  {
    name: 'bash',
    description: 'Run a shell command',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
  {
    name: 'read_file',
    description: 'Read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
]

const TOKEN = 'test-session-token'

/** The client-side twin of the server's NDJSON framing, over a Unix socket. */
class SocketTransport {
  constructor(socket) {
    this.socket = socket
    this.buffer = ''
    this.onmessage = undefined
    this.onerror = undefined
    this.onclose = undefined
  }

  async start() {
    this.socket.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8')
      let newline = this.buffer.indexOf('\n')
      while (newline !== -1) {
        const line = this.buffer.slice(0, newline).trim()
        this.buffer = this.buffer.slice(newline + 1)
        if (line.length > 0) this.onmessage?.(JSON.parse(line))
        newline = this.buffer.indexOf('\n')
      }
    })
    this.socket.on('close', () => this.onclose?.())
    this.socket.on('error', (error) => this.onerror?.(error))
  }

  async send(message) {
    await new Promise((resolve, reject) => {
      this.socket.write(`${JSON.stringify(message)}\n`, (error) => (error ? reject(error) : resolve()))
    })
  }

  async close() {
    this.socket.end()
  }
}

async function server(t, tools = TOOLS) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const socketPath = join(dir, 's.sock')
  const pending = new PendingTools()
  const instance = new ToolSocketServer(socketPath, () => tools, pending, TOKEN)
  await instance.listen()
  t.after(async () => {
    await instance.close()
  })
  return { socketPath, pending, instance }
}

async function connectClient(t, socketPath, token = TOKEN) {
  const socket = connect(socketPath)
  socket.write(`AUTH ${token}\n`)
  const instance = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} })
  await instance.connect(new SocketTransport(socket))
  t.after(async () => {
    try {
      await instance.close()
    } catch {
      // The server may already be gone.
    }
  })
  return instance
}

test('lists the harness tool surface with MCP-safe names', async (t) => {
  const { socketPath } = await server(t)
  const client = await connectClient(t, socketPath)
  const listed = await client.listTools()
  assert.deepEqual(
    listed.tools.map((tool) => tool.name),
    ['bash', 'read_file'],
  )
  assert.equal(listed.tools[0].description, 'Run a shell command')
  assert.equal(listed.tools[0].inputSchema.properties.command.type, 'string')
  assert.equal(listed.tools[0].annotations.readOnlyHint, false)
  assert.equal(listed.tools[0]._meta, undefined, 'agy lazy-loads the schema cache; tools are not forced eager')
})

test('the socket is owner-only and the first line must be the session AUTH token', async (t) => {
  const { socketPath, pending, instance } = await server(t)
  assert.equal(statSync(socketPath).mode & 0o777, 0o600)
  assert.equal(instance.token, TOKEN)

  // A connection that sends MCP traffic without the AUTH line is dropped
  // before it can list or call any tool.
  const unauthenticated = connect(socketPath)
  await new Promise((resolve) => unauthenticated.once('connect', resolve))
  unauthenticated.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
  const closed = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 2000)
    unauthenticated.on('close', () => {
      clearTimeout(timer)
      resolve(true)
    })
    unauthenticated.on('error', () => {})
  })
  assert.equal(closed, true, 'an unauthenticated peer is disconnected')
  assert.equal(pending.busy, false)

  // A wrong token is rejected too.
  const wrong = connect(socketPath)
  await new Promise((resolve) => wrong.once('connect', resolve))
  wrong.write('AUTH wrong-token\n')
  const wrongClosed = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 2000)
    wrong.on('close', () => {
      clearTimeout(timer)
      resolve(true)
    })
    wrong.on('error', () => {})
  })
  assert.equal(wrongClosed, true)

  // The real token still works on the same server.
  const client = await connectClient(t, socketPath, instance.token)
  assert.equal((await client.listTools()).tools.length, 2)
})

test('routes a tools/call to the pending registry and returns the harness result', async (t) => {
  const { socketPath, pending } = await server(t)
  const client = await connectClient(t, socketPath)
  pending.expect('agy-call-1', 'bash', { command: 'ls' })
  const dispatched = client.callTool({ name: 'bash', arguments: { command: 'ls' } })
  pending.resolve('agy-call-1', { content: [{ type: 'text', text: 'file.txt' }] })
  const result = await dispatched
  assert.equal(result.content.length, 1)
  assert.equal(result.content[0].type, 'text')
  assert.equal(result.content[0].text, 'file.txt')
  assert.equal(pending.busy, false, 'the resolved call leaves the registry')
})

test('a call that precedes its announcement waits for it', async (t) => {
  const { socketPath, pending } = await server(t)
  const client = await connectClient(t, socketPath)
  const dispatched = client.callTool({ name: 'bash', arguments: {} })
  // The MCP request beat the stream event, like a fast child dispatch.
  setTimeout(() => {
    pending.expect('agy-call-2', 'bash')
    pending.resolve('agy-call-2', { content: [{ type: 'text', text: 'late' }] })
  }, 20)
  const result = await dispatched
  assert.equal(result.content[0].text, 'late')
})

test('parallel same-name calls receive the result matching their arguments', async (t) => {
  const { socketPath, pending } = await server(t)
  const client = await connectClient(t, socketPath)
  pending.expect('read-a', 'read_file', { path: '/a' })
  pending.expect('read-b', 'read_file', { path: '/b' })
  // Issue B before A; the socket hander must pair each request with its own
  // announcement rather than FIFO order.
  const callB = client.callTool({ name: 'read_file', arguments: { path: '/b' } })
  const callA = client.callTool({ name: 'read_file', arguments: { path: '/a' } })
  pending.resolve('read-a', { content: [{ type: 'text', text: 'A' }] })
  pending.resolve('read-b', { content: [{ type: 'text', text: 'B' }] })
  assert.equal((await callA).content[0].text, 'A')
  assert.equal((await callB).content[0].text, 'B')
})

test('rejects a call for a tool the harness does not offer', async (t) => {
  const { socketPath } = await server(t)
  const client = await connectClient(t, socketPath)
  await assert.rejects(client.callTool({ name: 'nonexistent', arguments: {} }), /nonexistent|does not offer/)
})

test('a second bridge connection shares the same registry', async (t) => {
  const { socketPath, pending } = await server(t)
  const first = await connectClient(t, socketPath)
  const second = await connectClient(t, socketPath)
  pending.expect('agy-call-1', 'bash')
  const dispatched = second.callTool({ name: 'bash', arguments: {} })
  pending.resolve('agy-call-1', { content: [{ type: 'text', text: 'shared' }] })
  const result = await dispatched
  assert.equal(result.content[0].text, 'shared')
  const listed = await first.listTools()
  assert.equal(listed.tools.length, 2)
})

test('close removes the socket file and cancels parked calls', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const socketPath = join(dir, 's.sock')
  const pending = new PendingTools()
  const instance = new ToolSocketServer(socketPath, () => TOOLS, pending)
  await instance.listen()
  assert.ok(existsSync(socketPath))
  pending.expect('agy-call-1', 'bash')
  const parked = pending.call('bash')
  await instance.close()
  const result = await parked
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /Cancelled/)
  assert.equal(existsSync(socketPath), false)
})

test('a failed socket write rejects, destroys the stream and does not poison later sends', async () => {
  const stream = new EventEmitter()
  stream.destroyed = false
  stream.write = (text, callback) => callback(new Error('write failed'))
  stream.end = () => {}
  stream.destroy = () => {
    stream.destroyed = true
  }
  const transport = new ServerTransport(stream)
  await assert.rejects(transport.send({ jsonrpc: '2.0', id: 1 }), /write failed/)
  assert.equal(stream.destroyed, true)
  await assert.rejects(transport.send({ jsonrpc: '2.0', id: 2 }), /socket is closed/)
})
