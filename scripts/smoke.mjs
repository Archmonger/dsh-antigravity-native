// End-to-end smoke test for the adapter, outside DSH.
//
// It makes REAL Antigravity calls through your own `agy` login and therefore
// spends tokens against your Google account. It uses a temporary DSH_HOME so
// it does not touch your real provider state. The one thing it does touch
// outside the temp dir is ~/.gemini/config/mcp_config.json: agy discovers MCP
// servers only from that global file, so the harness entry is installed there
// while the smoke runs and restored byte-for-byte afterwards (the adapter's
// dispose does this; the same file is used in production).
//
//   npm run smoke
//   AGY_MODEL=gemini-3-pro npm run smoke
//   AGY_EXECUTABLE=/path/to/agy npm run smoke
//
// Requirements: the Antigravity CLI on PATH (or AGY_EXECUTABLE), signed in
// once with `agy` in a terminal. Not signed in? The first step fails with an
// auth error; run `agy` interactively once, then retry.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { which } from '../lib/env.js'

const EXECUTABLE = process.env.AGY_EXECUTABLE
if (EXECUTABLE === undefined && which('agy') === undefined) {
  console.error('The Antigravity CLI (`agy`) was not found on PATH.')
  console.error('Install it, then run `agy` once in a terminal and sign in with your Google account.')
  console.error('Alternatively set AGY_EXECUTABLE=/path/to/agy and retry.')
  process.exit(1)
}

const scratch = mkdtempSync(join(tmpdir(), 'dsh-antigravity-agent-'))
process.env.DSH_HOME = scratch
const { AntigravityAdapter } = await import('../lib/adapter.js')

const MODEL = process.env.AGY_MODEL

const system = (text) => ({ role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (content) =>
  ({ role: 'assistant', content, source: { kind: 'model', provider: 'antigravity-agent', model: MODEL ?? 'default' } })
const toolResult = (id, text) => ({
  role: 'tool',
  content: [{ type: 'text', text }],
  toolCallId: id,
  source: { kind: 'tool', callId: id },
})

const adapter = new AntigravityAdapter({
  config: {
    ...(EXECUTABLE ? { executable: EXECUTABLE } : {}),
    ...(MODEL ? { models: [{ id: MODEL }] } : {}),
    idleMinutes: 1,
  },
  ctx: { get: () => undefined, llm: {} },
  // Debug lines go to stderr so the smoke shows what agy reports at launch
  // (init event, MCP server status) — the details the live spike needs.
  log: {
    debug: (fmt, ...args) => console.error('[agy]', fmt.replaceAll('%s', '{}'), ...args),
    info: (fmt, ...args) => console.error('[agy]', fmt.replaceAll('%s', '{}'), ...args),
  },
})

async function step(label, options) {
  const blocks = []
  let usage
  let finish
  console.log(`\n=== ${label} ===`)
  for await (const chunk of adapter.stream(options)) {
    if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
    if (chunk.type === 'usage') usage = chunk.usage
    if (chunk.type === 'block-end') blocks.push(chunk.block)
    if (chunk.type === 'finish') finish = chunk.reason
  }
  console.log(`\n[${label}] finish=${finish?.kind} usage=${JSON.stringify(usage)}`)
  return { blocks, usage }
}

const base = system('You are a smoke test. Follow the user instruction exactly and answer in one short sentence.')
const sessionId = `smoke-${Date.now()}`

try {
  const first = await step('turn 1', {
    provider: 'antigravity-agent',
    model: MODEL,
    sessionId,
    messages: [base, user('Reply with exactly: hola')],
    tools: [],
  })

  // DSH would persist this assistant message and append the next user message.
  await step('turn 2 (resume)', {
    provider: 'antigravity-agent',
    model: MODEL,
    sessionId,
    messages: [
      base,
      user('Reply with exactly: hola'),
      assistant(first.blocks),
      user('Reply with exactly: adios'),
    ],
    tools: [],
  })

  const echo = {
    name: 'echo',
    description: 'Echoes the given text. Call it when the user asks for an echo.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'text to echo' } },
      required: ['text'],
    },
  }
  const toolHistory = [base, user('Call the echo tool with text "ping", then tell me what it returned.')]
  const toolSession = `smoke-tool-${Date.now()}`
  const toolTurn = await step('tool round', {
    provider: 'antigravity-agent',
    model: MODEL,
    sessionId: toolSession,
    messages: toolHistory,
    tools: [echo],
  })
  const call = toolTurn.blocks.find((block) => block.type === 'tool-call')
  if (call === undefined) throw new Error('agy did not call the echo tool')
  const emitted = JSON.parse(call.arguments)
  if (typeof emitted.text !== 'string') {
    throw new Error(`agy's echo call did not carry its text argument (emitted ${call.arguments})`)
  }
  await step('tool continuation', {
    provider: 'antigravity-agent',
    model: MODEL,
    sessionId: toolSession,
    messages: [...toolHistory, assistant(toolTurn.blocks), toolResult(call.id, 'pong')],
    tools: [echo],
  })
} catch (error) {
  console.error(`\nSmoke test failed: ${error?.message ?? error}`)
  if (error?.code === 'AUTH' || /auth|sign in|login|credential/i.test(String(error?.message))) {
    console.error('Hint: run `agy` once in a terminal and sign in with your Google account, then retry.')
  }
  process.exitCode = 1
} finally {
  await adapter.dispose()
  rmSync(scratch, { recursive: true, force: true })
}

if (process.exitCode === undefined) console.log('\nSmoke test completed.')
process.exit(process.exitCode ?? 0)
