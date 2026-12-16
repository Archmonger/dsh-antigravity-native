#!/usr/bin/env node
/**
 * The MCP stdio↔Unix-socket bridge Antigravity spawns.
 *
 * Antigravity starts MCP servers as child processes with the environment of
 * the launching program (on stream-json, the plugin sets
 * `DSH_ANTIGRAVITY_SOCKET`/`DSH_ANTIGRAVITY_TOKEN` there; on ACP they travel
 * only in this harness server's `mcpServers[].env`). The script learns which
 * DSH session owns it, authenticates with the per-session token, and proxies
 * newline-delimited JSON between its stdio and that session's Unix socket.
 *
 * When the socket or token is absent (Antigravity started by hand, outside
 * DSH) the bridge exits non-zero with a note, leaving the user's manual run
 * on its own built-in tools.
 *
 * @module dsh-antigravity-native/bridge
 */

import { connect } from 'node:net'

function argValue(flag) {
  const index = process.argv.indexOf(flag)
  return index === -1 ? undefined : process.argv[index + 1]
}

const socketPath = argValue('--socket') ?? process.env.DSH_ANTIGRAVITY_SOCKET
const token = argValue('--token') ?? process.env.DSH_ANTIGRAVITY_TOKEN

if (socketPath === undefined || socketPath.length === 0) {
  process.stderr.write(
    'dsh-antigravity-native: DSH_ANTIGRAVITY_SOCKET is not set; this MCP server was started outside a DSH session.\n',
  )
  process.exit(1)
}
if (token === undefined || token.length === 0) {
  process.stderr.write('dsh-antigravity-native: DSH_ANTIGRAVITY_TOKEN is not set; this MCP server has no session credential.\n')
  process.exit(1)
}

const RETRIES = 5
const RETRY_DELAY_MS = 400

function fail(message, error) {
  process.stderr.write(`dsh-antigravity-native: ${message}${error === undefined ? '' : ` (${error.message ?? error})`}\n`)
  process.exit(1)
}

function attempt(retry) {
  const socket = connect(socketPath)
  socket.setTimeout(0)
  socket.on('connect', () => {
    // The server requires this first line before any MCP traffic. The token
    // travels in the bridge's environment (or args), never in the socket path.
    socket.write(`AUTH ${token}\n`)
    process.stdin.resume()
    process.stdin.on('data', (chunk) => {
      if (!socket.write(chunk)) process.stdin.pause()
    })
    process.stdin.on('end', () => socket.end())
    socket.on('drain', () => process.stdin.resume())
    socket.on('data', (chunk) => {
      if (!process.stdout.write(chunk)) socket.pause()
    })
    process.stdout.on('drain', () => socket.resume())
    socket.on('close', () => process.exit(0))
    socket.on('error', (error) => fail('socket error', error))
  })
  socket.on('error', (error) => {
    if (retry < RETRIES && (error.code === 'ECONNREFUSED' || error.code === 'ENOENT')) {
      setTimeout(() => attempt(retry + 1), RETRY_DELAY_MS)
      return
    }
    fail(`cannot reach the DSH session socket at ${socketPath}`, error)
  })
}

// The socket is owner-only (0600) and requires the per-session AUTH token;
// a stale file from a dead session must not look like a server.
attempt(0)

process.stdout.on('error', () => process.exit(0))
