/**
 * End-to-end tests of the provider against scripts/fake-agy.mjs: the full
 * park/resume tool loop, resume across stream calls, resume failure replay,
 * auth errors, launch flags and the ephemeral path.
 *
 * The fake speaks the real wire protocol, so these tests exercise the adapter,
 * session, turn, socket server, MCP config and record store together.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AntigravityAdapter } from '../lib/adapter.js'

const FAKE_AGY = fileURLToPath(new URL('../scripts/fake-agy.mjs', import.meta.url))
const FAKE_ACP = fileURLToPath(new URL('../scripts/fake-agy-acp.mjs', import.meta.url))

const TOOLS = [
  {
    name: 'bash',
    description: 'Run a shell command',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
]

const ENV_KEYS = [
  'DSH_HOME',
  'FAKE_AGY_SCENARIO',
  'FAKE_AGY_STATE',
  'FAKE_AGY_TOOL',
  'FAKE_AGY_TOOL_ARGS',
  'FAKE_AGY_ARGS_OUT',
  'FAKE_AGY_STARTUPS',
  'FAKE_AGY_TICK_MS',
  'FAKE_ACP_SCENARIO',
  'FAKE_ACP_STATE',
  'FAKE_ACP_TOOL',
  'FAKE_ACP_TOOL_ARGS',
  'FAKE_ACP_STARTUPS',
  'FAKE_ACP_TICK_MS',
  'ANTIGRAVITY_GEMINI_DIR',
  'ANTIGRAVITY_APP_DATA_DIR',
]

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (text) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  source: { kind: 'model', provider: 'antigravity-agent' },
})
const assistantToolCall = (id, name, args) => ({
  role: 'assistant',
  content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
  source: { kind: 'model', provider: 'antigravity-agent' },
})
const toolResult = (callId, text) => ({ role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] })

/**
 * A scratch home plus fake-agy environment for one test. Every path the
 * provider touches (record store, session sockets, MCP config, fake
 * conversation state) stays inside the scratch directory.
 */
function sandbox(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-it-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const saved = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
  process.env.DSH_HOME = join(dir, 'dsh-home')
  process.env.FAKE_AGY_STATE = join(dir, 'agy-state')
  process.env.FAKE_AGY_STARTUPS = join(dir, 'startups.ndjson')
  process.env.FAKE_AGY_TICK_MS = '1'
  process.env.FAKE_ACP_STATE = join(dir, 'fake-acp-state')
  process.env.FAKE_ACP_STARTUPS = join(dir, 'fake-acp-startups.ndjson')
  process.env.FAKE_ACP_TICK_MS = '1'
  // The plugin writes its permissions file under the agy gemini dir; keep
  // that write inside the scratch directory.
  process.env.ANTIGRAVITY_GEMINI_DIR = join(dir, 'gemini-home')
  for (const [key, value] of Object.entries(overrides)) process.env[key] = value
  return {
    dir,
    config: (extra = {}) => ({
      executable: FAKE_AGY,
      mcpConfigPath: join(dir, 'mcp_config.json'),
      parkQuiesceMs: 120,
      // The suite's fake speaks the stream-json wire; the ACP transport has
      // its own fake and its own tests.
      transport: 'stream-json',
      models: [{ id: 'gemini-test', name: 'Gemini Test' }],
      ...extra,
    }),
    /** One entry per fake-agy launch, in order. */
    startups: () =>
      readFileSync(process.env.FAKE_AGY_STARTUPS, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line)),
    /** One entry per ACP protocol call the fake recorded, in order. */
    acpStartups: () =>
      readFileSync(process.env.FAKE_ACP_STARTUPS, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line)),
  }
}

function adapterFor(config, t) {
  const adapter = new AntigravityAdapter({ config, ctx: { get: () => undefined } })
  t.after(() => adapter.dispose())
  return adapter
}

async function collect(adapter, options) {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

const textOf = (chunks) => chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
const finishOf = (chunks) => chunks.find((chunk) => chunk.type === 'finish')?.reason
const toolCallsOf = (chunks) =>
  chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'tool-call').map((chunk) => chunk.block)

test('a text turn finishes with stop and the next call resumes the same conversation', async (t) => {
  const { config, startups } = sandbox(t)
  const adapter = adapterFor(config(), t)

  const first = await collect(adapter, {
    sessionId: 'session-1',
    model: 'gemini-test',
    messages: [user('hello world')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(first), { kind: 'stop' })
  const reply = textOf(first)
  assert.match(reply, /^Echo: /)
  assert.match(reply, /hello world/)

  // The conversation id is recorded so the next call resumes instead of replaying.
  const record = adapter.store.get('session-1')
  assert.equal(typeof record.conversationId, 'string')

  const second = await collect(adapter, {
    sessionId: 'session-1',
    model: 'gemini-test',
    messages: [user('hello world'), assistant(reply), user('second question')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(second), { kind: 'stop' })
  assert.match(textOf(second), /^Echo: /)

  // The live process kept one conversation alive: no second launch, two prompts.
  assert.equal(startups().length, 1)
  const state = JSON.parse(
    readFileSync(join(process.env.FAKE_AGY_STATE, `conversation-${record.conversationId}.json`), 'utf8'),
  )
  assert.equal(state.prompts, 2)
})

test('a tool round parks the process and resumes with the harness result', async (t) => {
  const { config, startups } = sandbox(t, {
    FAKE_AGY_SCENARIO: 'tool',
    FAKE_AGY_TOOL_ARGS: JSON.stringify({ command: 'ls' }),
  })
  const adapter = adapterFor(config(), t)

  const first = await collect(adapter, {
    sessionId: 'session-2',
    model: 'gemini-test',
    messages: [user('list the files')],
    tools: TOOLS,
  })
  // The announcement becomes a tool-call block; the round ends on tool-calls.
  const calls = toolCallsOf(first)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'bash')
  assert.deepEqual(JSON.parse(calls[0].arguments), { command: 'ls' })
  assert.deepEqual(finishOf(first), { kind: 'tool-calls' })

  // The process is parked with the call waiting for the harness.
  const entry = adapter.entries.get('session-2')
  assert.ok(entry.process.parked instanceof Set)
  assert.equal(entry.process.parked.size, 1)
  assert.equal(entry.process.session.ended, false, 'the process survives the park')
  const callId = [...entry.process.parked][0]

  // The harness ran the tool and sends the result back; the same process finishes.
  const second = await collect(adapter, {
    sessionId: 'session-2',
    model: 'gemini-test',
    messages: [user('list the files'), assistantToolCall(callId, 'bash', { command: 'ls' }), toolResult(callId, 'file.txt')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(second), { kind: 'stop' })
  assert.match(textOf(second), /Done after running bash\./)
  // The completion echo must not re-announce a tool call.
  assert.equal(toolCallsOf(second).length, 0)
  // One launch for the whole round.
  assert.equal(startups().length, 1)

  // The fake reports conversation-cumulative usage: prompt 1 added 600 input
  // and 41 output tokens, and the session had seen no result before, so this
  // step's delta is the whole report. (Cache deltas are unit-tested.)
  const usage = second.find((chunk) => chunk.type === 'usage')?.usage
  assert.ok(usage !== undefined)
  assert.equal(usage.inputTokens, 600)
  assert.equal(usage.outputTokens, 41)
})

test('the lazy dispatcher surface announces through call_mcp_tool', async (t) => {
  const { config } = sandbox(t, { FAKE_AGY_SCENARIO: 'lazy', FAKE_AGY_TOOL_ARGS: JSON.stringify({ command: 'ls -la' }) })
  const adapter = adapterFor(config(), t)

  const first = await collect(adapter, {
    sessionId: 'session-3',
    model: 'gemini-test',
    messages: [user('list the files')],
    tools: TOOLS,
  })
  const calls = toolCallsOf(first)
  assert.equal(calls.length, 1, 'the dispatcher announcement maps back to the harness tool')
  assert.equal(calls[0].name, 'bash')
  assert.deepEqual(JSON.parse(calls[0].arguments), { command: 'ls -la' }, 'the emitted arguments are the dispatcher payload, not the wrapper')
  assert.deepEqual(finishOf(first), { kind: 'tool-calls' })

  const entry = adapter.entries.get('session-3')
  const callId = [...entry.process.parked][0]
  const second = await collect(adapter, {
    sessionId: 'session-3',
    model: 'gemini-test',
    messages: [user('list the files'), assistantToolCall(callId, 'bash', {}), toolResult(callId, 'file.txt')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(second), { kind: 'stop' })
  assert.match(textOf(second), /Done after running bash\./)
})

test('a stale resume replays the whole history in a fresh conversation', async (t) => {
  const { config, startups } = sandbox(t)

  // First provider instance (say, before a DSH restart) holds the conversation.
  const first = adapterFor(config(), t)
  const reply = textOf(
    await collect(first, {
      sessionId: 'session-4',
      model: 'gemini-test',
      messages: [user('remember this')],
      tools: TOOLS,
    }),
  )
  const conversationId = first.store.get('session-4').conversationId
  await first.dispose() // flushes sessions.json and stops the process

  // The saved conversation vanishes (pruned, moved, or the id went stale).
  rmSync(join(process.env.FAKE_AGY_STATE, `conversation-${conversationId}.json`))

  // The new instance finds the record, tries to resume, fails, and replays.
  const second = adapterFor(config(), t)
  const chunks = await collect(second, {
    sessionId: 'session-4',
    model: 'gemini-test',
    messages: [user('remember this'), assistant(reply), user('are you still there?')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(chunks), { kind: 'stop' })
  assert.match(textOf(chunks), /^Echo: /)
  assert.match(textOf(chunks), /are you still there\?/, 'the replay carried the new user message')

  // The launch log proves the sequence: fresh, resume of the old id (which the
  // fake rejected by exiting), then a fresh retry.
  assert.deepEqual(
    startups().map((entry) => entry.conversation),
    [null, conversationId, null],
  )

  const record = second.store.get('session-4')
  assert.equal(typeof record.conversationId, 'string')
  assert.notEqual(record.conversationId, conversationId)
})

test('an auth failure surfaces as an AUTH error and drops the record', async (t) => {
  const { config } = sandbox(t, { FAKE_AGY_SCENARIO: 'error' })
  const adapter = adapterFor(config(), t)

  await assert.rejects(
    collect(adapter, {
      sessionId: 'session-5',
      model: 'gemini-test',
      messages: [user('hello')],
      tools: TOOLS,
    }),
    (error) => error.code === 'AUTH',
  )
  // The interrupted turn is remembered so the next input continues, not replays.
  const record = adapter.store.get('session-5')
  assert.equal(record?.interrupted, true)
})

test('a history edit retires the live process and starts fresh', async (t) => {
  const { config, startups } = sandbox(t)
  const adapter = adapterFor(config(), t)

  await collect(adapter, {
    sessionId: 'session-6',
    model: 'gemini-test',
    messages: [user('first')],
    tools: TOOLS,
  })

  // The user edited the first message: the prefix no longer matches and the
  // live process cannot continue a history it did not write.
  const second = await collect(adapter, {
    sessionId: 'session-6',
    model: 'gemini-test',
    messages: [user('first (edited)'), user('and a follow up')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(second), { kind: 'stop' })
  assert.match(textOf(second), /and a follow up/)

  // The retired process was replaced by a fresh launch without a conversation.
  const launches = startups()
  assert.equal(launches.length, 2)
  assert.equal(launches[0].conversation, null)
  assert.equal(launches[1].conversation, null)
  assert.ok(readdirSync(process.env.FAKE_AGY_STATE).length >= 2, 'the edited history got its own conversation')
})

test('ephemeral calls (titles, summaries) get their own process and finish', async (t) => {
  const { config } = sandbox(t)
  const adapter = adapterFor(config(), t)

  const chunks = await collect(adapter, {
    sessionId: 'session-7',
    purpose: 'title',
    model: 'gemini-test',
    messages: [user('give this conversation a short title')],
  })
  assert.deepEqual(finishOf(chunks), { kind: 'stop' })
  assert.match(textOf(chunks), /^Echo: /)
  assert.equal(adapter.entries.get('session-7'), undefined, 'ephemeral calls leave no session entry')
})

test('launch flags carry the model, the settings baseline and the session socket', async (t) => {
  const { config, dir } = sandbox(t)
  process.env.FAKE_AGY_ARGS_OUT = join(dir, 'args.json')
  const adapter = adapterFor(config({ denyTools: ['command'] }), t)

  await collect(adapter, {
    sessionId: 'session-9',
    model: 'gemini-test',
    messages: [user('hi')],
    tools: TOOLS,
  })

  const args = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'))
  assert.equal(args.model, 'gemini-test')
  assert.equal(args.conversation, undefined, 'a fresh launch carries no conversation')
  assert.equal(args.socketSet, true, 'the session socket travels in the environment')
  assert.deepEqual(args.settings.permissions.allow, ['mcp(dsh-harness/*)'])
  assert.ok(args.settings.permissions.deny.includes('command(*)'), 'the action deny baseline is always applied')
  assert.ok(args.settings.permissions.deny.includes('command'), 'user denyTools entries are appended to the baseline')
})

test('the acp transport writes the permissions file into a dedicated cli dir', async (t) => {
  const { config, dir, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  await collect(adapter, {
    sessionId: 'acp-3',
    model: 'gemini-4-neon',
    messages: [user('hi')],
  })
  const settingsPath = join(dir, 'gemini-home', 'antigravity-cli', 'dsh-antigravity-agent', 'settings.json')
  const doc = JSON.parse(readFileSync(settingsPath, 'utf8'))
  assert.deepEqual(doc.permissions.allow, ['mcp(dsh-harness/*)'])
  assert.deepEqual(doc.permissions.deny, ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)'])
  const launch = acpStartups()[0]
  assert.equal(launch.method, 'argv', 'the fake records its launch argv first')
  assert.ok(launch.argv.includes('--cli_dir_name'), 'the launch names the cli dir holding the settings file')
  assert.equal(launch.argv[launch.argv.indexOf('--cli_dir_name') + 1], 'dsh-antigravity-agent')
})

test('the auto model launches agy without a --model flag', async (t) => {
  const { config, dir } = sandbox(t)
  process.env.FAKE_AGY_ARGS_OUT = join(dir, 'args.json')
  const adapter = adapterFor(config(), t)

  await collect(adapter, {
    sessionId: 'session-auto',
    model: 'auto',
    messages: [user('hi')],
  })

  const args = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'))
  assert.equal(args.model, undefined, 'agy rejects a literal --model auto; omission is its own default')
})

test('the host effort rides along as --effort beside the base model', async (t) => {
  const { config, dir } = sandbox(t)
  process.env.FAKE_AGY_ARGS_OUT = join(dir, 'args.json')
  const adapter = adapterFor(config(), t)

  await collect(adapter, {
    sessionId: 'session-effort',
    model: 'gemini-test',
    reasoningEffort: 'medium',
    messages: [user('hi')],
  })

  const args = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'))
  assert.equal(args.model, 'gemini-test')
  assert.equal(args.effort, 'medium')
})

test('a variant model id never carries --effort (agy rejects the combination)', async (t) => {
  const { config, dir } = sandbox(t)
  process.env.FAKE_AGY_ARGS_OUT = join(dir, 'args.json')
  const adapter = adapterFor(config(), t)

  await collect(adapter, {
    sessionId: 'session-variant',
    model: 'gemini-test-high',
    reasoningEffort: 'low',
    messages: [user('hi')],
  })

  const args = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'))
  assert.equal(args.model, 'gemini-test-high')
  assert.equal(args.effort, undefined)
})

test('the auto model ignores an effort the session still carries', async (t) => {
  const { config, dir } = sandbox(t)
  process.env.FAKE_AGY_ARGS_OUT = join(dir, 'args.json')
  const adapter = adapterFor(config(), t)

  await collect(adapter, {
    sessionId: 'session-auto-effort',
    model: 'auto',
    reasoningEffort: 'high',
    messages: [user('hi')],
  })

  const args = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'))
  assert.equal(args.model, undefined)
  assert.equal(args.effort, undefined)
})

test('an effort change restarts the process and resumes the conversation', async (t) => {
  const { config, dir, startups } = sandbox(t)
  process.env.FAKE_AGY_ARGS_OUT = join(dir, 'args.json')
  const adapter = adapterFor(config(), t)

  const first = await collect(adapter, {
    sessionId: 'session-effort-switch',
    model: 'gemini-test',
    reasoningEffort: 'low',
    messages: [user('hello world')],
  })
  const record = adapter.store.get('session-effort-switch')

  await collect(adapter, {
    sessionId: 'session-effort-switch',
    model: 'gemini-test',
    reasoningEffort: 'xhigh',
    messages: [user('hello world'), assistant(textOf(first)), user('second question')],
  })

  const launches = startups()
  assert.equal(launches.length, 2, 'the effort change retired the live process')
  assert.equal(launches[1].conversation, record.conversationId, 'the new process resumed the conversation')
  const args = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'))
  assert.equal(args.effort, 'xhigh')
  assert.equal(args.conversation, record.conversationId)
})

test('dispose stops the process, removes the socket and restores the MCP config', async (t) => {
  const { config, dir } = sandbox(t, { FAKE_AGY_SCENARIO: 'tool' })
  const mcpConfigPath = join(dir, 'mcp_config.json')
  writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { other: { command: 'x' } } }, null, 2))
  const adapter = new AntigravityAdapter({ config: config({ mcpConfigPath }), ctx: { get: () => undefined } })

  const first = await collect(adapter, {
    sessionId: 'session-8',
    model: 'gemini-test',
    messages: [user('list the files')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(first), { kind: 'tool-calls' })
  const entry = adapter.entries.get('session-8')
  const session = entry.process.session
  const socketPath = entry.process.toolServer.socketPath

  await adapter.dispose()

  assert.equal(session.ended, true, 'the parked process was stopped')
  assert.equal(adapter.entries.size, 0)
  const restored = JSON.parse(readFileSync(mcpConfigPath, 'utf8'))
  assert.deepEqual(restored, { mcpServers: { other: { command: 'x' } } }, 'the MCP config is restored byte-for-byte')
  assert.ok(!readFileSync(mcpConfigPath, 'utf8').includes('dsh-harness'))
  assert.equal(existsSync(socketPath), false, 'the session socket file is gone')
})

test('the acp transport streams thinking as reasoning blocks', async (t) => {
  const { config, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const chunks = await collect(adapter, {
    sessionId: 'acp-1',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    messages: [user('why is the sky blue')],
  })
  const reasoning = chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join('')
  assert.match(reasoning, /Thinking about the request\./)
  assert.match(reasoning, /Two steps of reasoning in one block\./)
  assert.ok(
    chunks.some((chunk) => chunk.type === 'block-start' && chunk.blockType === 'reasoning'),
    'the thinking opens a reasoning block',
  )
  assert.equal(textOf(chunks), 'The sky is blue. Because of scattering.')
  assert.deepEqual(finishOf(chunks), { kind: 'stop' })
  const calls = acpStartups().filter((call) => call.method !== 'argv')
  assert.deepEqual(
    calls.map((call) => call.method),
    ['session/new', 'session/set_model', 'session/set_config_option'],
  )
  assert.deepEqual(calls[0].mcpServers, [], 'no tools means no bridge to register')
  assert.equal(calls[1].modelId, 'gemini-4-neon')
  assert.equal(calls[2].configId, 'thought_level')
  assert.equal(calls[2].value, 'high')
})

test('the acp transport parks on a harness tool call and resumes with the harness result', async (t) => {
  const { config } = sandbox(t, {
    FAKE_ACP_SCENARIO: 'tool',
    FAKE_ACP_TOOL_ARGS: JSON.stringify({ command: 'ls' }),
  })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const first = await collect(adapter, {
    sessionId: 'acp-2',
    model: 'gemini-4-neon',
    messages: [user('list the files')],
    tools: TOOLS,
  })
  const calls = toolCallsOf(first)
  assert.equal(calls.length, 1, 'the MCP dispatch maps back to the harness tool')
  assert.equal(calls[0].name, 'bash')
  assert.deepEqual(JSON.parse(calls[0].arguments), { command: 'ls' })
  assert.deepEqual(finishOf(first), { kind: 'tool-calls' })

  const entry = adapter.entries.get('acp-2')
  assert.ok(entry.process.parked instanceof Set)
  assert.equal(entry.process.parked.size, 1)
  assert.equal(entry.process.session.ended, false, 'the process survives the park')
  const callId = [...entry.process.parked][0]

  const second = await collect(adapter, {
    sessionId: 'acp-2',
    model: 'gemini-4-neon',
    messages: [user('list the files'), assistantToolCall(callId, 'bash', { command: 'ls' }), toolResult(callId, 'file.txt')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(second), { kind: 'stop' })
  assert.match(textOf(second), /Done after running bash\./)
  // The completion echo must not re-announce a tool call.
  assert.equal(toolCallsOf(second).length, 0)
})

test('the auto-compact override defaults to the last possible moment and rides the launch env', async (t) => {
  const { config, startups } = sandbox(t)
  const adapter = adapterFor(config(), t)
  await collect(adapter, { sessionId: 'env-1', model: 'gemini-test', messages: [user('hi')], tools: TOOLS })
  assert.equal(startups()[0].autoCompact, '100%', 'the default keeps agy compacting only at the window edge')

  const custom = adapterFor(config({ autoCompactOverride: '95%' }), t)
  await collect(custom, { sessionId: 'env-2', model: 'gemini-test', messages: [user('hi')], tools: TOOLS })
  assert.equal(startups()[1].autoCompact, '95%', 'a configured override rides the launch')

  const off = adapterFor(config({ autoCompactOverride: '' }), t)
  await collect(off, { sessionId: 'env-3', model: 'gemini-test', messages: [user('hi')], tools: TOOLS })
  assert.equal(startups()[2].autoCompact, null, 'an empty override leaves agy server default')
})
