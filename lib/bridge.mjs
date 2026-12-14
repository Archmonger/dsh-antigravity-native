#!/usr/bin/env node
/**
 * The MCP stdio↔Unix-socket bridge Antigravity spawns.
 *
 * Antigravity starts MCP servers as child processes with the environment of
 * the launching program. The plugin sets `DSH_ANTIGRAVITY_SOCKET` on the
 * `agy` process, so this script — started by Antigravity — learns which DSH
 * session owns it and proxies newline-delimited JSON between its stdio and
 * that session's Unix socket.
 *
 * When the variable is absent (Antigravity started by hand, outside DSH) the
 * bridge exits non-zero with a note, leaving the user's manual run on its own
 * built-in tools.
 *
 * @module dsh-antigravity-agent/bridge
 */

import { connect } from 'node:net'

const socketPath = process.env.DSH_ANTIGRAVITY_SOCKET

if (socketPath === undefined || socketPath.length === 0) {
  process.stderr.write(
    'dsh-antigravity-agent: DSH_ANTIGRAVITY_SOCKET is not set; this MCP server was started outside a DSH session.\n',
  )
  process.exit(1)
}

const RETRIES = 5
const RETRY_DELAY_MS = 400

function fail(message, error) {
  process.stderr.write(`dsh-antigravity-agent: ${message}${error === undefined ? '' : ` (${error.message ?? error})`}\n`)
  process.exit(1)
}

function attempt(retry) {
  const socket = connect(socketPath)
  socket.setTimeout(0)
  socket.on('connect', () => {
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

// The socket is writable by the DSH host only; a stale file from a dead
// session must not look like a server.
attempt(0)

process.stdout.on('error', () => process.exit(0))