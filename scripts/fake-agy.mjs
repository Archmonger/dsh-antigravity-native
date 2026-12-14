#!/usr/bin/env node
/**
 * A stand-in for the `agy` CLI, faithful to the protocol this plugin speaks.
 *
 * It is NOT Antigravity; it exists so the full park/resume loop can be tested
 * offline. It implements:
 *
 * - the stream-json wire: an `init` event, `step_update` events with
 *   `text_delta` / `tool_info`, and a terminal `result` per prompt with
 *   conversation-cumulative `usage`;
 * - the stdin protocol: `{"event":"user","message":{"content":[...]}}`;
 * - the MCP client side: when a scenario calls a harness tool, it connects to
 *   `DSH_ANTIGRAVITY_SOCKET` (the socket the plugin serves), performs the
 *   MCP initialize handshake and issues `tools/call`, then BLOCKS on the
 *   response exactly like a real agy dispatch does;
 * - conversation state under `FAKE_AGY_STATE`, so `--conversation <id>` can
 *   resume, and a missing conversation file exits non-zero like a stale id.
 *
 * Scenario selection via `FAKE_AGY_SCENARIO`: `text` (default), `tool`,
 * `lazy` (the dispatcher surface), `error`, `cumulative`. The tool called is
 * `FAKE_AGY_TOOL` (default `bash`); arguments travel as JSON in
 * `FAKE_AGY_TOOL_ARGS`. Launch flags are recorded to `FAKE_AGY_ARGS_OUT`.
 *
 * @module dsh-antigravity-agent/scripts/fake-agy
 */

import { connect } from 'node:net'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const SCENARIO = process.env.FAKE_AGY_SCENARIO ?? 'text'
const TOOL = process.env.FAKE_AGY_TOOL ?? 'bash'
const TOOL_ARGS = (() => {
  try {
    return JSON.parse(process.env.FAKE_AGY_TOOL_ARGS ?? '{}')
  } catch {
    return {}
  }
})()
const STATE_DIR = process.env.FAKE_AGY_STATE
const ARGS_OUT = process.env.FAKE_AGY_ARGS_OUT
/** Append-only launch log: every process records the flags it was started with. */
const STARTUPS_OUT = process.env.FAKE_AGY_STARTUPS
const SOCKET = process.env.DSH_ANTIGRAVITY_SOCKET
const TICK_MS = Number(process.env.FAKE_AGY_TICK_MS ?? 2)

/** Parse argv the way the plugin passes it. */
function parseArgs(argv) {
  const out = { model: undefined, conversation: undefined, settings: undefined, extra: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--input-format' || arg === '--output-format') i++
    else if (arg === '--model') out.model = argv[++i]
    else if (arg === '--conversation') out.conversation = argv[++i]
    else if (arg === '--settings') out.settings = argv[++i]
    else out.extra.push(arg)
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.settings !== undefined) {
  try {
    JSON.parse(args.settings)
  } catch {
    process.stderr.write('fake-agy: --settings is not valid JSON\n')
    process.exit(1)
  }
}
if (ARGS_OUT !== undefined) {
  mkdirSync(join(ARGS_OUT, '..'), { recursive: true })
  writeFileSync(
    ARGS_OUT,
    JSON.stringify({
      model: args.model,
      conversation: args.conversation,
      settings: args.settings === undefined ? undefined : JSON.parse(args.settings),
      extra: args.extra,
      socketSet: SOCKET !== undefined,
      scenario: SCENARIO,
    }),
  )
}

/** Conversation state, cumulative like the real usage report. */
function loadConversation(id) {
  if (STATE_DIR === undefined) return { id, prompts: 0, usage: { input_tokens: 0, output_tokens: 0, cached_tokens: 0 } }
  const path = join(STATE_DIR, `conversation-${id}.json`)
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function saveConversation(record) {
  if (STATE_DIR === undefined) return
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(join(STATE_DIR, `conversation-${record.id}.json`), JSON.stringify(record))
}

if (STARTUPS_OUT !== undefined) {
  mkdirSync(join(STARTUPS_OUT, '..'), { recursive: true })
  appendFileSync(
    STARTUPS_OUT,
    `${JSON.stringify({ conversation: args.conversation ?? null, scenario: SCENARIO, socketSet: SOCKET !== undefined })}\n`,
  )
}

// A fresh launch starts a new conversation; only an explicit `--conversation`
// can go stale, and that must exit non-zero like the real CLI does.
const conversationId = args.conversation ?? randomUUID()
let conversation =
  args.conversation === undefined
    ? { id: conversationId, prompts: 0, usage: { input_tokens: 0, output_tokens: 0, cached_tokens: 0 } }
    : loadConversation(conversationId)
if (conversation === undefined) {
  process.stderr.write(`fake-agy: conversation "${conversationId}" not found\n`)
  process.exit(1)
}

/** Emit one NDJSON event. */
function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Minimal MCP client over the Unix socket: initialize, then call one tool. */
async function mcpCall(toolName, toolArgs) {
  if (SOCKET === undefined) throw new Error('fake-agy: DSH_ANTIGRAVITY_SOCKET is not set but the scenario needs a tool call')
  const socket = connect(SOCKET)
  const pending = new Map()
  let buffer = ''
  let nextId = 0
  const done = Promise.withResolvers()
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf('\n')
      if (line.length === 0) continue
      const message = JSON.parse(line)
      if (message.id !== undefined && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id)
        pending.delete(message.id)
        if (message.error !== undefined) reject(new Error(message.error.message ?? 'MCP error'))
        else resolve(message.result)
      }
    }
  })
  socket.on('error', (error) => done.reject(error))
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      setTimeout(() => reject(new Error(`MCP ${method} timed out`)), 60_000).unref?.()
    })
  await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'fake-agy', version: '1.0.0' },
  })
  socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  const result = await request('tools/call', { name: toolName, arguments: toolArgs })
  socket.end()
  return result
}

/** The assistant text for this prompt. */
function replyText(promptText) {
  if (SCENARIO === 'tool' || SCENARIO === 'lazy') return `Done after running ${TOOL}.`
  if (SCENARIO === 'error') return ''
  // Echo the TAIL: the runtime note and checkpoint prefixes are long, and the
  // user's own words are what tests assert arrived.
  return `Echo: ${promptText.slice(-80)}`
}

async function runPrompt(promptText) {
  if (SCENARIO === 'error') {
    emit({ type: 'result', conversation_id: conversationId, status: 'ERROR', response: 'Not signed in. Please run `agy` and sign in with your Google account.', num_turns: 1, duration_seconds: 0.1 })
    return
  }

  // The model "thinks", then answers with text.
  emit({ type: 'step_update', step_type: 'agent_response', state: 'ACTIVE' })
  const text = replyText(promptText)
  const words = text.split(' ')
  for (let i = 0; i < words.length; i += 3) {
    const delta = words.slice(i, i + 3).join(' ') + (i + 3 < words.length ? ' ' : '')
    emit({ type: 'step_update', step_type: 'agent_response', state: 'ACTIVE', text_delta: delta })
    await sleep(TICK_MS)
  }
  emit({ type: 'step_update', step_type: 'agent_response', state: 'DONE' })

  if (SCENARIO === 'tool' || SCENARIO === 'lazy') {
    // Announce the tool call, then dispatch it and BLOCK, exactly like a real
    // agy whose MCP handler is waiting for the harness's answer.
    const toolInfo =
      SCENARIO === 'lazy'
        ? { name: 'call_mcp_tool', parameters: { serverName: 'dsh-harness', toolName: TOOL, arguments: TOOL_ARGS } }
        : { name: `mcp_dsh-harness_${TOOL}`, parameters: TOOL_ARGS }
    emit({ type: 'step_update', step_type: 'tool', state: 'ACTIVE', tool_info: toolInfo })
    const wireName = SCENARIO === 'lazy' ? TOOL : TOOL
    const result = await mcpCall(wireName, TOOL_ARGS)
    emit({ type: 'step_update', step_type: 'tool', state: 'DONE', tool_info: { name: toolInfo.name, output: result } })
    emit({ type: 'step_update', step_type: 'agent_response', state: 'ACTIVE', text_delta: replyText(promptText) })
    emit({ type: 'step_update', step_type: 'agent_response', state: 'DONE' })
  }

  conversation.prompts += 1
  const step = SCENARIO === 'cumulative' ? 1000 : 100
  conversation.usage.input_tokens += 500 + step * conversation.prompts
  conversation.usage.output_tokens += 40 + conversation.prompts
  conversation.usage.cached_tokens += conversation.prompts > 1 ? 400 : 0
  saveConversation(conversation)
  emit({
    type: 'result',
    conversation_id: conversationId,
    status: 'SUCCESS',
    response: text,
    num_turns: conversation.prompts,
    usage: { ...conversation.usage },
    duration_seconds: 0.2,
  })
}

emit({
  type: 'init',
  conversation_id: conversationId,
  version: 'fake-agy 0.1.0',
  mcp_servers: [{ name: 'dsh-harness', status: 'connected' }],
})

/** stdin: NDJSON user events. */
let buffer = ''
let queue = Promise.resolve()
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline !== -1) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    newline = buffer.indexOf('\n')
    if (line.length === 0) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      process.stderr.write('fake-agy: malformed stdin line\n')
      process.exit(1)
    }
    if (event?.event === 'user') {
      const content = event.message?.content
      const text = Array.isArray(content)
        ? content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
        : String(content ?? '')
      queue = queue.then(() => runPrompt(text)).catch((error) => {
        process.stderr.write(`fake-agy: ${error?.message ?? error}\n`)
        emit({ type: 'result', conversation_id: conversationId, status: 'ERROR', response: String(error?.message ?? error), num_turns: 1, duration_seconds: 0 })
      })
    }
    // Unknown events (e.g. interrupt) are ignored, like the real CLI's tolerance.
  }
})
process.stdin.on('end', () => {
  queue.then(() => process.exit(0))
})
process.on('SIGTERM', () => process.exit(0))