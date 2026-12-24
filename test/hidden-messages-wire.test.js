/**
 * Offline wire checks for DSH-injected hidden messages: timeline notices,
 * todo reminders and arbitrary producer-sourced user messages must reach the
 * agent both on normal turns and when appended during a parked tool round.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AntigravityAdapter } from '../lib/adapter.js'
import { unseenParts } from '../lib/history.js'

const FAKE_ACP = fileURLToPath(new URL('../scripts/fake-agy-acp.mjs', import.meta.url))
const FAKE_AGY = fileURLToPath(new URL('../scripts/fake-agy.mjs', import.meta.url))
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const assistantToolCall = (id, name, args) => ({
  role: 'assistant',
  content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
  source: { kind: 'model', provider: 'antigravity-native' },
})
const assistant = (text) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  source: { kind: 'model', provider: 'antigravity-native' },
})
const toolResult = (callId, text) => ({ role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] })
const hidden = (kind, text, form = 'notice') => ({
  role: 'user',
  source: { kind, form, summary: text },
  content: [{ type: 'text', text }],
})

test('unseenParts keeps hidden producer-sourced user messages in the wire payload', async () => {
  const messages = [
    user('real question'),
    hidden('timeline-priority', 'Timeline reminder: keep the plan current.'),
    hidden('bili-nudge', 'Context is at 86%; summarize before continuing.'),
    hidden('todo-reminder', 'Update the todo list before the next step.'),
  ]
  const parts = await unseenParts(messages, 0)
  const all = JSON.stringify(parts)
  assert.match(all, /Timeline reminder: keep the plan current\./)
  assert.match(all, /Context is at 86%; summarize before continuing\./)
  assert.match(all, /Update the todo list before the next step\./)
})

test('a timeline notice appended after the user turn reaches the ACP agent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agyhw-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const keys = [
    'DSH_HOME',
    'FAKE_ACP_STARTUPS',
    'FAKE_ACP_PROMPTS',
    'FAKE_ACP_STATE',
    'FAKE_ACP_TICK_MS',
    'ANTIGRAVITY_GEMINI_DIR',
  ]
  const saved = {}
  for (const key of keys) saved[key] = process.env[key]
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
  process.env.DSH_HOME = join(dir, 'h')
  process.env.FAKE_ACP_STARTUPS = join(dir, 'startups.ndjson')
  process.env.FAKE_ACP_PROMPTS = join(dir, 'prompts.ndjson')
  process.env.FAKE_ACP_STATE = join(dir, 'state')
  process.env.FAKE_ACP_TICK_MS = '1'
  process.env.ANTIGRAVITY_GEMINI_DIR = join(dir, 'gemini-home')

  const adapter = new AntigravityAdapter({
    config: {
      executable: FAKE_ACP,
      transport: 'acp',
      nativeTools: false,
      mcpConfigPath: join(dir, 'mcp_config.json'),
      parkQuiesceMs: 120,
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    },
    ctx: { get: () => undefined },
  })
  t.after(() => adapter.dispose())

  const reminder = 'Timeline notice: two milestones are overdue; re-plan now.'
  let reply = ''
  for await (const chunk of adapter.stream({
    sessionId: 'hidden-wire-session',
    model: 'gemini-4-neon',
    messages: [user('First question')],
    tools: [],
  })) {
    if (chunk.type === 'text-delta') reply += chunk.text
  }
  for await (const _chunk of adapter.stream({
    sessionId: 'hidden-wire-session',
    model: 'gemini-4-neon',
    messages: [user('First question'), assistant(reply), user('What should I do next?'), hidden('timeline-priority', reminder)],
    tools: [],
  })) {
    // drain
  }
  const prompts = readFileSync(process.env.FAKE_ACP_PROMPTS, 'utf8').trim().split('\n').map((line) => JSON.parse(line).prompt)
  assert.equal(prompts.length, 2, 'the second call reused the live ACP process')
  assert.match(JSON.stringify(prompts.at(-1)), /Timeline notice: two milestones are overdue; re-plan now\./)
  assert.match(JSON.stringify(prompts.at(-1)), /What should I do next\?/)
})

test('hidden timeline and bili notices arriving during a parked tool round reach agy', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agyhp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const keys = [
    'DSH_HOME',
    'FAKE_ACP_STARTUPS',
    'FAKE_ACP_PROMPTS',
    'FAKE_ACP_TOOL_RESULTS',
    'FAKE_ACP_STATE',
    'FAKE_ACP_TICK_MS',
    'FAKE_ACP_SCENARIO',
    'FAKE_ACP_TOOL_ARGS',
    'ANTIGRAVITY_GEMINI_DIR',
  ]
  const saved = {}
  for (const key of keys) saved[key] = process.env[key]
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
  process.env.DSH_HOME = join(dir, 'h')
  process.env.FAKE_ACP_STARTUPS = join(dir, 'startups.ndjson')
  process.env.FAKE_ACP_PROMPTS = join(dir, 'prompts.ndjson')
  process.env.FAKE_ACP_TOOL_RESULTS = join(dir, 'tool-results.ndjson')
  process.env.FAKE_ACP_STATE = join(dir, 'state')
  process.env.FAKE_ACP_TICK_MS = '1'
  process.env.FAKE_ACP_SCENARIO = 'tool'
  process.env.FAKE_ACP_TOOL_ARGS = JSON.stringify({ command: 'ls' })
  process.env.ANTIGRAVITY_GEMINI_DIR = join(dir, 'gemini-home')

  const adapter = new AntigravityAdapter({
    config: {
      executable: FAKE_ACP,
      transport: 'acp',
      nativeTools: false,
      mcpConfigPath: join(dir, 'mcp_config.json'),
      parkQuiesceMs: 120,
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    },
    ctx: { get: () => undefined },
  })
  t.after(() => adapter.dispose())

  for await (const _chunk of adapter.stream({
    sessionId: 'hidden-parked-session',
    model: 'gemini-4-neon',
    messages: [user('list the files')],
    tools: [{ name: 'bash', description: 'run', parameters: { type: 'object', properties: {} } }],
  })) {
    // drain
  }
  const callId = [...adapter.entries.get('hidden-parked-session').process.parked][0]
  const timeline = 'Timeline notice: first tool result is stale.'
  const nudge = 'Bili nudge: context budget is now 86%.'
  for await (const _chunk of adapter.stream({
    sessionId: 'hidden-parked-session',
    model: 'gemini-4-neon',
    messages: [
      user('list the files'),
      assistantToolCall(callId, 'bash', { command: 'ls' }),
      toolResult(callId, 'file.txt'),
      hidden('timeline-priority', timeline),
      hidden('bili-nudge', nudge),
    ],
    tools: [{ name: 'bash', description: 'run', parameters: { type: 'object', properties: {} } }],
  })) {
    // drain
  }
  const results = readFileSync(process.env.FAKE_ACP_TOOL_RESULTS, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.match(JSON.stringify(results.at(-1)), /Timeline notice: first tool result is stale\./)
  assert.match(JSON.stringify(results.at(-1)), /Bili nudge: context budget is now 86%\./)
})

test('a hidden timeline notice also reaches the stream-json transport', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agysh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const keys = [
    'DSH_HOME',
    'FAKE_AGY_STARTUPS',
    'FAKE_AGY_PROMPTS',
    'FAKE_AGY_TOOL_RESULTS',
    'FAKE_AGY_STATE',
    'FAKE_AGY_TICK_MS',
    'ANTIGRAVITY_GEMINI_DIR',
  ]
  const saved = {}
  for (const key of keys) saved[key] = process.env[key]
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
  process.env.DSH_HOME = join(dir, 'h')
  process.env.FAKE_AGY_STARTUPS = join(dir, 's')
  process.env.FAKE_AGY_PROMPTS = join(dir, 'p')
  process.env.FAKE_AGY_TOOL_RESULTS = join(dir, 't')
  process.env.FAKE_AGY_STATE = join(dir, 'state')
  process.env.FAKE_AGY_TICK_MS = '1'
  process.env.ANTIGRAVITY_GEMINI_DIR = join(dir, 'gemini-home')

  const adapter = new AntigravityAdapter({
    config: {
      executable: FAKE_AGY,
      transport: 'stream-json',
      mcpConfigPath: join(dir, 'mcp_config.json'),
      parkQuiesceMs: 120,
      models: [{ id: 'gemini-test', name: 'Gemini Test' }],
    },
    ctx: { get: () => undefined },
  })
  t.after(() => adapter.dispose())

  let reply = ''
  for await (const chunk of adapter.stream({
    sessionId: 'hidden-stream-json',
    model: 'gemini-test',
    messages: [user('First')],
    tools: [],
  })) {
    if (chunk.type === 'text-delta') reply += chunk.text
  }
  const reminder = 'Timeline notice: update the plan now.'
  for await (const _chunk of adapter.stream({
    sessionId: 'hidden-stream-json',
    model: 'gemini-test',
    messages: [user('First'), assistant(reply), user('Second'), hidden('timeline-priority', reminder)],
    tools: [],
  })) {
    // drain
  }
  const prompts = readFileSync(process.env.FAKE_AGY_PROMPTS, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).prompt)
  assert.match(prompts.at(-1), /Timeline notice: update the plan now\./)
  assert.match(prompts.at(-1), /Second/)
})
