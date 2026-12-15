/** End-to-end tests for the stdio↔socket bridge process. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BRIDGE = fileURLToPath(new URL('../lib/bridge.mjs', import.meta.url))
const TOKEN = 'test-bridge-token'

function run(env) {
  const child = spawn(process.execPath, [BRIDGE], {
    env: { PATH: process.env.PATH ?? '', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  return child
}

test('exits with a note when the session socket is not set', async () => {
  const child = run({ DSH_ANTIGRAVITY_SOCKET: '' })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const code = await new Promise((resolve) => child.on('exit', resolve))
  assert.equal(code, 1)
  assert.match(stderr, /DSH_ANTIGRAVITY_SOCKET is not set/)
})

test('exits with a note when the session token is not set', async () => {
  const child = run({ DSH_ANTIGRAVITY_SOCKET: '/tmp/unused.sock' })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const code = await new Promise((resolve) => child.on('exit', resolve))
  assert.equal(code, 1)
  assert.match(stderr, /DSH_ANTIGRAVITY_TOKEN is not set/)
})

test('proxies NDJSON between stdio and the session socket, and exits when it closes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const socketPath = join(dir, 's.sock')
  const sockets = new Set()
  const received = []
  const authLines = []
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    let buffer = ''
    let authenticated = false
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line.length > 0) {
          if (!authenticated) {
            authLines.push(line)
            authenticated = line === `AUTH ${TOKEN}`
            if (!authenticated) {
              socket.destroy()
              return
            }
            newline = buffer.indexOf('\n')
            continue
          }
          const message = JSON.parse(line)
          received.push(message)
          socket.write(`${JSON.stringify({ echo: message })}\n`)
        }
        newline = buffer.indexOf('\n')
      }
    })
  })
  await new Promise((resolve) => server.listen(socketPath, resolve))
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })

  const child = run({ DSH_ANTIGRAVITY_SOCKET: socketPath, DSH_ANTIGRAVITY_TOKEN: TOKEN })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })

  child.stdin.write(`${JSON.stringify({ hello: 'world' })}\n`)
  const echoed = await new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error('bridge did not echo within 5s')), 5000)
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      clearTimeout(timer)
      resolve(JSON.parse(buffer.slice(0, newline)))
    })
    child.on('exit', () => {
      clearTimeout(timer)
      reject(new Error('bridge exited before echoing'))
    })
  })
  assert.deepEqual(echoed, { echo: { hello: 'world' } })
  assert.deepEqual(received, [{ hello: 'world' }])
  assert.deepEqual(authLines, [`AUTH ${TOKEN}`], 'the bridge authenticates before proxying MCP traffic')

  // When the session socket closes, the bridge exits cleanly.
  for (const socket of sockets) socket.destroy()
  const code = await new Promise((resolve) => child.on('exit', resolve))
  assert.equal(code, 0)
})

test('gives up after retries when the session socket never appears', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-'))
  const socketPath = join(dir, 'missing.sock')
  const child = run({ DSH_ANTIGRAVITY_SOCKET: socketPath, DSH_ANTIGRAVITY_TOKEN: TOKEN })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const code = await new Promise((resolve) => child.on('exit', resolve))
  assert.equal(code, 1)
  assert.match(stderr, /cannot reach the DSH session socket/)
  rmSync(dir, { recursive: true, force: true })
})
