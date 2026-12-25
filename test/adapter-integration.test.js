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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { AntigravityAdapter, denyOutside } from '../lib/adapter.js'

const FAKE_AGY = fileURLToPath(new URL('../scripts/fake-agy.mjs', import.meta.url))
const FAKE_ACP = fileURLToPath(new URL('../scripts/fake-agy-acp.mjs', import.meta.url))

const TOOLS = [
  {
    name: 'bash',
    description: 'Run a shell command',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
]

const MIXED_TOOLS = [
  { name: 'bash', description: 'shell', parameters: { type: 'object' } },
  { name: 'read', description: 'read', parameters: { type: 'object' } },
  { name: 'write', description: 'write', parameters: { type: 'object' } },
  { name: 'edit', description: 'edit', parameters: { type: 'object' } },
  { name: 'glob', description: 'glob', parameters: { type: 'object' } },
  { name: 'grep', description: 'grep', parameters: { type: 'object' } },
  { name: 'read_image', description: 'img', parameters: { type: 'object' } },
  { name: 'working_directory', description: 'cwd', parameters: { type: 'object' } },
  { name: 'cu_screenshot', description: 'cu', parameters: { type: 'object' } },
  { name: 'notion_search', description: 'notion', parameters: { type: 'object' } },
  { name: 'subagent', description: 'sub', parameters: { type: 'object' } },
  { name: 'list_subagent_models', description: 'models', parameters: { type: 'object' } },
]

const ENV_KEYS = [
  'DSH_HOME',
  'FAKE_AGY_SCENARIO',
  'FAKE_AGY_STATE',
  'FAKE_AGY_TOOL',
  'FAKE_AGY_TOOL_ARGS',
  'FAKE_AGY_ARGS_OUT',
  'FAKE_AGY_STARTUPS',
  'FAKE_AGY_PROMPTS',
  'FAKE_AGY_TOOL_RESULTS',
  'FAKE_AGY_TICK_MS',
  'FAKE_ACP_SCENARIO',
  'FAKE_ACP_STATE',
  'FAKE_ACP_TOOL',
  'FAKE_ACP_TOOL_ARGS',
  'FAKE_ACP_STARTUPS',
  'FAKE_ACP_PROMPTS',
  'FAKE_ACP_TOOL_RESULTS',
  'FAKE_ACP_TICK_MS',
  'FAKE_ACP_FAIL_PROMPT',
  'FAKE_AGY_FAIL_PROMPT',
  'ANTIGRAVITY_GEMINI_DIR',
  'ANTIGRAVITY_APP_DATA_DIR',
]

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (text) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  source: { kind: 'model', provider: 'antigravity-native' },
})
const assistantToolCall = (id, name, args, beforeCall) => ({
  role: 'assistant',
  content: [
    ...(beforeCall === undefined ? [] : [{ type: 'text', text: beforeCall }]),
    { type: 'tool-call', id, name, arguments: JSON.stringify(args) },
  ],
  source: { kind: 'model', provider: 'antigravity-native' },
})
const toolResult = (callId, text) => ({ role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] })
const contextMessage = (kind, text) => ({
  role: 'user',
  source: { kind },
  content: [{ type: 'text', text }],
})
const runtimeContext = (cwd) => ({
  role: 'user',
  source: {
    kind: 'runtime-context',
    sections: [{ name: 'working-directory:current', text: `Current working directory: "${cwd}".` }],
  },
  content: [
    {
      type: 'text',
      text: `<system-reminder>\nThe following information describes your current session:\n\nCurrent working directory: "${cwd}".\n</system-reminder>`,
    },
  ],
})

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
  process.env.FAKE_AGY_PROMPTS = join(dir, 'agy-prompts.ndjson')
  process.env.FAKE_AGY_TOOL_RESULTS = join(dir, 'agy-tool-results.ndjson')
  process.env.FAKE_AGY_TICK_MS = '1'
  process.env.FAKE_ACP_STATE = join(dir, 'fake-acp-state')
  process.env.FAKE_ACP_STARTUPS = join(dir, 'fake-acp-startups.ndjson')
  process.env.FAKE_ACP_PROMPTS = join(dir, 'acp-prompts.ndjson')
  process.env.FAKE_ACP_TOOL_RESULTS = join(dir, 'acp-tool-results.ndjson')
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
      // its own fake and its own tests. Legacy bridge mode keeps `bash` bridged
      // and action denies on so existing integration fixtures exercise them.
      transport: 'stream-json',
      nativeTools: false,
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
    agyPrompts: () =>
      readFileSync(process.env.FAKE_AGY_PROMPTS, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line)),
    acpPrompts: () =>
      readFileSync(process.env.FAKE_ACP_PROMPTS, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line)),
    agyToolResults: () =>
      existsSync(process.env.FAKE_AGY_TOOL_RESULTS)
        ? readFileSync(process.env.FAKE_AGY_TOOL_RESULTS, 'utf8')
            .trim()
            .split('\n')
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line))
        : [],
    acpToolResults: () =>
      existsSync(process.env.FAKE_ACP_TOOL_RESULTS)
        ? readFileSync(process.env.FAKE_ACP_TOOL_RESULTS, 'utf8')
            .trim()
            .split('\n')
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line))
        : [],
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
const blocksText = (blocks) => blocks.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')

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
    messages: [
      user('list the files'),
      assistantToolCall(callId, 'bash', { command: 'ls' }, 'Done after running bash.'),
      toolResult(callId, 'file.txt'),
    ],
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

test('a parked stream-json tool round forwards injected nudges to agy', async (t) => {
  const { config, agyToolResults } = sandbox(t, {
    FAKE_AGY_SCENARIO: 'tool',
    FAKE_AGY_TOOL_ARGS: JSON.stringify({ command: 'ls' }),
  })
  const adapter = adapterFor(config(), t)
  await collect(adapter, {
    sessionId: 'session-nudge',
    model: 'gemini-test',
    messages: [user('list the files')],
    tools: TOOLS,
  })
  const callId = [...adapter.entries.get('session-nudge').process.parked][0]
  const reminder = 'You are repeating the exact same tool call with identical arguments.'
  const second = await collect(adapter, {
    sessionId: 'session-nudge',
    model: 'gemini-test',
    messages: [
      user('list the files'),
      assistantToolCall(callId, 'bash', { command: 'ls' }, 'Done after running bash.'),
      toolResult(callId, 'file.txt'),
      contextMessage('repeat-tool-reminder', reminder),
    ],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(second), { kind: 'stop' })
  const results = agyToolResults()
  assert.equal(results.length, 1)
  assert.match(JSON.stringify(results[0].result), /file\.txt/, 'the tool output still reaches agy')
  assert.match(JSON.stringify(results[0].result), new RegExp(reminder), 'the injected nudge reaches agy')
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
    messages: [
      user('list the files'),
      assistantToolCall(callId, 'bash', { command: 'ls -la' }, 'Done after running bash.'),
      toolResult(callId, 'file.txt'),
    ],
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
  assert.equal(args.tokenSet, true, 'the stream-json bridge also receives the per-session credential')
  const schemaDir = join(dir, 'gemini-home', 'antigravity-cli', 'mcp')
  assert.equal(args.settings.agentMode, '', 'headless launches stay in Default mode, not Auto')
  assert.deepEqual(args.settings.permissions.allow, ['mcp(dsh-harness/*)', `read_file(${schemaDir})`])
  assert.ok(args.settings.permissions.deny.includes('command(*)'), 'the action deny baseline is always applied')
  assert.ok(
    args.settings.permissions.deny.includes(`read_file(${resolve(process.cwd())})`),
    'the workspace root is denied so built-in reads cannot bypass the harness',
  )
  assert.ok(args.settings.permissions.deny.includes('command'), 'user denyTools entries are appended to the baseline')
})

test('ACP keeps socket and credential out of the child environment and in the harness server entry', async (t) => {
  const { config, acpStartups } = sandbox(t, {
    FAKE_ACP_SCENARIO: 'tool',
    FAKE_ACP_TOOL_ARGS: JSON.stringify({ command: 'ls' }),
  })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  await collect(adapter, {
    sessionId: 'acp-mcp-env',
    model: 'gemini-4-neon',
    messages: [user('list the files')],
    tools: TOOLS,
  })
  const calls = acpStartups()
  const argv = calls.find((call) => call.method === 'argv')
  const sessionNew = calls.find((call) => call.method === 'session/new')
  assert.equal(argv.envSocket, false, 'the ACP child environment has no DSH socket')
  assert.equal(argv.envToken, false, 'the ACP child environment has no DSH credential')
  assert.equal(sessionNew.hasSocket, true, 'the harness MCP entry carries the socket')
  assert.equal(sessionNew.hasToken, true, 'the harness MCP entry carries the credential')
})

test('a workspace root overlapping the schema cache is refused on stream-json', async (t) => {
  const { config, dir } = sandbox(t)
  const adapter = adapterFor(config({ extraArgs: ['--add-dir', dir] }), t)
  await assert.rejects(
    collect(adapter, {
      sessionId: 'overlap-stream',
      model: 'gemini-test',
      messages: [user('hi')],
      tools: TOOLS,
    }),
    (error) => error.code === 'PROVIDER_ERROR' && /overlaps the Antigravity schema cache/.test(error.message),
  )
  assert.equal(adapter.entries.get('overlap-stream')?.process, undefined)
  // No process was launched for the refused session.
  const startups = join(dir, 'startups.ndjson')
  if (existsSync(startups)) assert.equal(readFileSync(startups, 'utf8').trim(), '')
})

test('a workspace root overlapping the schema cache warns and keeps ACP schema reads allowed', async (t) => {
  const { config, dir, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(
    config({ transport: 'acp', executable: FAKE_ACP, extraArgs: ['--add-dir', dir] }),
    t,
  )
  await collect(adapter, {
    sessionId: 'overlap-acp',
    model: 'gemini-4-neon',
    messages: [user('hi')],
  })
  const schemaDir = join(dir, 'gemini-home', 'antigravity-cli', 'mcp')
  const settings = join(dir, 'gemini-home', 'antigravity-cli', 'dsh-antigravity-native', 'settings.json')
  const doc = JSON.parse(readFileSync(settings, 'utf8'))
  assert.ok(doc.permissions.allow.includes(`read_file(${schemaDir})`))
  assert.equal(doc.permissions.deny.includes(`read_file(${dir})`), false, 'the overlapping root deny is skipped')
  assert.ok(acpStartups().some((call) => call.method === 'session/new'))
})

test('by default DSH tools stay bridged and agy built-in actions are denied', async (t) => {
  const { config, dir, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const cfg = config({ transport: 'acp', executable: FAKE_ACP })
  delete cfg.nativeTools
  const adapter = adapterFor(cfg, t)
  await collect(adapter, {
    sessionId: 'dsh-tools-default',
    model: 'gemini-4-neon',
    messages: [user('hi')],
    tools: MIXED_TOOLS,
  })
  const settings = join(dir, 'gemini-home', 'antigravity-cli', 'dsh-antigravity-native', 'settings.json')
  const doc = JSON.parse(readFileSync(settings, 'utf8'))
  for (const denied of ['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', `read_file(${resolve(process.cwd())})`]) {
    assert.ok(doc.permissions.deny.includes(denied), `expected ${denied} to be denied in default DSH-tools mode`)
  }
  assert.ok(doc.permissions.deny.includes(`read_file(${join(dir, 'gemini-home', 'config')})`))
  assert.ok(acpStartups().some((call) => call.method === 'session/new'))
  const entry = adapter.entries.get('dsh-tools-default')
  assert.deepEqual(entry.tools.map((tool) => tool.name), MIXED_TOOLS.map((tool) => tool.name))
})

test('nativeTools: true enables agy built-ins and suppresses overlapping DSH tools', async (t) => {
  const { config, dir, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const cfg = config({ transport: 'acp', executable: FAKE_ACP, nativeTools: true })
  const adapter = adapterFor(cfg, t)
  await collect(adapter, {
    sessionId: 'native-tools-opt-in',
    model: 'gemini-4-neon',
    messages: [user('hi')],
    tools: MIXED_TOOLS,
  })
  const settings = join(dir, 'gemini-home', 'antigravity-cli', 'dsh-antigravity-native', 'settings.json')
  const doc = JSON.parse(readFileSync(settings, 'utf8'))
  for (const denied of ['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', `read_file(${resolve(process.cwd())})`]) {
    assert.equal(doc.permissions.deny.includes(denied), false, `expected ${denied} not to be denied in nativeTools mode`)
  }
  assert.ok(doc.permissions.deny.includes(`read_file(${join(dir, 'gemini-home', 'config')})`))
  assert.ok(acpStartups().some((call) => call.method === 'session/new'))
  const entry = adapter.entries.get('native-tools-opt-in')
  assert.deepEqual(
    entry.tools.map((tool) => tool.name),
    ['cu_screenshot', 'notion_search', 'subagent', 'list_subagent_models'],
  )
})

test('an already-live session stops its process when the launch settings check fails', async (t) => {
  const { config } = sandbox(t)
  const settings = config()
  const adapter = adapterFor(settings, t)
  const first = await collect(adapter, {
    sessionId: 'live-invalid-launch',
    model: 'gemini-test',
    messages: [user('hi')],
  })
  assert.deepEqual(finishOf(first), { kind: 'stop' })
  const entry = adapter.entries.get('live-invalid-launch')
  const session = entry.process.session
  // Simulate the executable disappearing after the session is live.
  settings.executable = join(process.env.FAKE_AGY_STATE, 'missing-agy')
  await assert.rejects(
    collect(adapter, {
      sessionId: 'live-invalid-launch',
      model: 'gemini-test',
      messages: [user('hi'), assistant(textOf(first)), user('next')],
    }),
    (error) => error.code === 'ANTIGRAVITY_MISSING',
  )
  assert.equal(session.ended, true, 'the live process is stopped before the error is reported')
  assert.equal(adapter.entries.get('live-invalid-launch')?.process, undefined)
})

test('the acp transport writes the permissions file into a dedicated cli dir', async (t) => {
  const { config, dir, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  await collect(adapter, {
    sessionId: 'acp-3',
    model: 'gemini-4-neon',
    messages: [user('hi')],
  })
  const settingsPath = join(dir, 'gemini-home', 'antigravity-cli', 'dsh-antigravity-native', 'settings.json')
  const doc = JSON.parse(readFileSync(settingsPath, 'utf8'))
  const schemaDir = join(dir, 'gemini-home', 'antigravity-cli', 'mcp')
  assert.equal(doc.agentMode, '')
  assert.deepEqual(doc.permissions.allow, ['mcp(dsh-harness/*)', `read_file(${schemaDir})`])
  for (const rule of [
    'command(*)',
    'write_file(*)',
    'read_url(*)',
    'execute_url(*)',
    `read_file(${resolve(process.cwd())})`,
    `read_file(${join(dir, 'gemini-home', 'config')})`,
  ]) {
    assert.ok(doc.permissions.deny.includes(rule), `expected baseline deny rule ${rule}`)
  }
  assert.equal(doc.permissions.deny.includes(`read_file(${schemaDir})`), false, 'the schema cache itself is never denied')
  const launch = acpStartups()[0]
  assert.equal(launch.method, 'argv', 'the fake records its launch argv first')
  assert.ok(launch.argv.includes('--cli_dir_name'), 'the launch names the cli dir holding the settings file')
  assert.equal(launch.argv[launch.argv.indexOf('--cli_dir_name') + 1], 'dsh-antigravity-native')
})

test('the runtime-context workspace becomes the launch cwd and the denied workspace read root', async (t) => {
  const { config, dir, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  await collect(adapter, {
    sessionId: 'runtime-workspace',
    model: 'gemini-4-neon',
    messages: [runtimeContext(workspace), user('hi')],
  })
  const launch = acpStartups().find((call) => call.method === 'session/new')
  assert.equal(launch.cwd, resolve(workspace), 'agy starts in the harness workspace')
  const settings = join(dir, 'gemini-home', 'antigravity-cli', 'dsh-antigravity-native', 'settings.json')
  const doc = JSON.parse(readFileSync(settings, 'utf8'))
  assert.ok(
    doc.permissions.deny.includes(`read_file(${resolve(workspace)})`),
    'workspace reads are denied by agy settings, so they never reach the fatal gate',
  )
})

test('denyOutside leaves the schema cache and its ancestors readable while denying siblings', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-deny-'))
  try {
    const schemaDir = join(root, 'gemini-home', 'antigravity-cli', 'mcp')
    mkdirSync(schemaDir, { recursive: true })
    mkdirSync(join(root, 'secret'), { recursive: true })
    mkdirSync(join(root, 'workspace'), { recursive: true })
    const denies = denyOutside(schemaDir, { stopAt: root })
    assert.ok(denies.includes(join(root, 'secret')))
    assert.ok(denies.includes(join(root, 'workspace')))
    assert.equal(denies.includes(join(root, 'gemini-home')), false, 'the schema cache chain stays readable')
    assert.equal(denies.includes(schemaDir), false, 'the schema cache itself is not denied')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('extra workspace roots are denied read_file while the schema cache stays readable', async (t) => {
  const { config, dir } = sandbox(t)
  process.env.FAKE_AGY_ARGS_OUT = join(dir, 'args.json')
  const adapter = adapterFor(config({ extraArgs: ['--add-dir', join(dir, 'extra-workspace')] }), t)

  await collect(adapter, {
    sessionId: 'session-extra-dir',
    model: 'gemini-test',
    messages: [user('hi')],
    tools: TOOLS,
  })

  const args = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'))
  const schemaDir = join(dir, 'gemini-home', 'antigravity-cli', 'mcp')
  assert.ok(args.settings.permissions.allow.includes(`read_file(${schemaDir})`))
  assert.ok(args.settings.permissions.deny.includes(`read_file(${join(dir, 'extra-workspace')})`))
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
    ['session/new', 'session/set_model'],
  )
  assert.deepEqual(calls[0].mcpServers, [], 'no tools means no bridge to register')
  assert.equal(calls[1].modelId, 'gemini-4-neon-high', 'the variant id encodes the requested effort')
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
    messages: [
      user('list the files'),
      assistantToolCall(callId, 'bash', { command: 'ls' }),
      toolResult(callId, 'file.txt'),
    ],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(second), { kind: 'stop' })
  assert.match(textOf(second), /Done after running bash\./)
  // The completion echo must not re-announce a tool call.
  assert.equal(toolCallsOf(second).length, 0)
})

test('a parked acp tool round forwards injected nudges to agy', async (t) => {
  const { config, acpToolResults } = sandbox(t, {
    FAKE_ACP_SCENARIO: 'tool',
    FAKE_ACP_TOOL_ARGS: JSON.stringify({ command: 'ls' }),
  })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  await collect(adapter, {
    sessionId: 'acp-nudge',
    model: 'gemini-4-neon',
    messages: [user('list the files')],
    tools: TOOLS,
  })
  const callId = [...adapter.entries.get('acp-nudge').process.parked][0]
  const reminder = 'You are repeating the exact same tool call with identical arguments.'
  const second = await collect(adapter, {
    sessionId: 'acp-nudge',
    model: 'gemini-4-neon',
    messages: [
      user('list the files'),
      assistantToolCall(callId, 'bash', { command: 'ls' }),
      toolResult(callId, 'file.txt'),
      contextMessage('repeat-tool-reminder', reminder),
    ],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(second), { kind: 'stop' })
  const results = acpToolResults()
  assert.equal(results.length, 1)
  assert.match(JSON.stringify(results[0].result), /file\.txt/)
  assert.match(JSON.stringify(results[0].result), new RegExp(reminder))
})

test('the auto-compact override defaults to the full window and rides the launch env', async (t) => {
  const { config, startups } = sandbox(t)
  const adapter = adapterFor(config(), t)
  await collect(adapter, { sessionId: 'env-1', model: 'gemini-test', messages: [user('hi')], tools: TOOLS })
  assert.equal(startups()[0].autoCompact, '100%', 'agy only compacts at the model\'s full window')

  const custom = adapterFor(config({ autoCompactOverride: '95%' }), t)
  await collect(custom, { sessionId: 'env-2', model: 'gemini-test', messages: [user('hi')], tools: TOOLS })
  assert.equal(startups()[1].autoCompact, '95%', 'a configured override rides the launch')

  const off = adapterFor(config({ autoCompactOverride: '' }), t)
  await collect(off, { sessionId: 'env-3', model: 'gemini-test', messages: [user('hi')], tools: TOOLS })
  assert.equal(startups()[2].autoCompact, null, 'an empty override leaves agy server default')
})

test('stream-json continues on a later prompt after a completed tool round', async (t) => {
  const { config, startups } = sandbox(t, {
    FAKE_AGY_SCENARIO: 'tool',
    FAKE_AGY_TOOL_ARGS: JSON.stringify({ command: 'ls' }),
  })
  const adapter = adapterFor(config(), t)
  const first = await collect(adapter, {
    sessionId: 'session-tool-3',
    model: 'gemini-test',
    messages: [user('list the files')],
    tools: TOOLS,
  })
  const callId = [...adapter.entries.get('session-tool-3').process.parked][0]
  const second = await collect(adapter, {
    sessionId: 'session-tool-3',
    model: 'gemini-test',
    messages: [
      user('list the files'),
      assistantToolCall(callId, 'bash', { command: 'ls' }, 'Done after running bash.'),
      toolResult(callId, 'file.txt'),
    ],
    tools: TOOLS,
  })
  assert.equal(adapter.entries.get('session-tool-3').process.parked, undefined)
  const reply = textOf(second)
  const third = await collect(adapter, {
    sessionId: 'session-tool-3',
    model: 'gemini-test',
    messages: [
      user('list the files'),
      assistantToolCall(callId, 'bash', { command: 'ls' }, 'Done after running bash.'),
      toolResult(callId, 'file.txt'),
      assistant(reply),
      user('what next?'),
    ],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(third), { kind: 'stop' }, 'a later turn must not try to resume a consumed tool call')
  assert.match(textOf(third), /Done after running bash\./)
  assert.equal(startups().length, 1, 'the same live process serves the third turn')
  assert.equal(adapter.entries.get('session-tool-3').process.parked, undefined)
  const state = JSON.parse(
    readFileSync(
      join(process.env.FAKE_AGY_STATE, `conversation-${adapter.store.get('session-tool-3').conversationId}.json`),
      'utf8',
    ),
  )
  assert.equal(state.prompts, 2, 'two user prompts reached the same conversation (the tool continuation is not a prompt)')
  assert.equal(state.lastPrompt, 'what next?', 'the third harness call reached the same conversation')
})

test('the acp transport continues on a later prompt after a completed tool round', async (t) => {
  const { config, acpStartups } = sandbox(t, {
    FAKE_ACP_SCENARIO: 'tool',
    FAKE_ACP_TOOL_ARGS: JSON.stringify({ command: 'ls' }),
  })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  await collect(adapter, {
    sessionId: 'acp-tool-3',
    model: 'gemini-4-neon',
    messages: [user('list the files')],
    tools: TOOLS,
  })
  const callId = [...adapter.entries.get('acp-tool-3').process.parked][0]
  const second = await collect(adapter, {
    sessionId: 'acp-tool-3',
    model: 'gemini-4-neon',
    messages: [user('list the files'), assistantToolCall(callId, 'bash', { command: 'ls' }), toolResult(callId, 'file.txt')],
    tools: TOOLS,
  })
  const third = await collect(adapter, {
    sessionId: 'acp-tool-3',
    model: 'gemini-4-neon',
    messages: [
      user('list the files'),
      assistantToolCall(callId, 'bash', { command: 'ls' }),
      toolResult(callId, 'file.txt'),
      assistant(textOf(second)),
      user('what next?'),
    ],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(third), { kind: 'stop' })
  assert.equal(acpStartups().filter((call) => call.method === 'argv').length, 1, 'one ACP process served all three prompts')
})

test('the acp transport clamps an unsupported effort to the variant family', async (t) => {
  const { config, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  await collect(adapter, {
    sessionId: 'acp-effort-clamp',
    model: 'gemini-4-carbon',
    reasoningEffort: 'xhigh',
    messages: [user('hi')],
  })
  const calls = acpStartups().filter((call) => call.method !== 'argv')
  assert.deepEqual(calls.map((call) => call.method), ['session/new', 'session/set_model'])
  assert.equal(calls[1].modelId, 'gemini-4-carbon-high')
})

test('the acp transport switches model and effort in the live session', async (t) => {
  const { config, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const first = await collect(adapter, {
    sessionId: 'acp-switch',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    messages: [user('first')],
  })
  const second = await collect(adapter, {
    sessionId: 'acp-switch',
    model: 'gemini-4-carbon',
    reasoningEffort: 'xhigh',
    messages: [user('first'), assistant(textOf(first)), user('second')],
  })
  assert.deepEqual(finishOf(second), { kind: 'stop' })
  assert.equal(acpStartups().filter((call) => call.method === 'argv').length, 1, 'no process restart')
  const models = acpStartups()
    .filter((call) => call.method === 'session/set_model')
    .map((call) => call.modelId)
  assert.deepEqual(models, ['gemini-4-neon-high', 'gemini-4-carbon-high'])
})

test('a compaction call runs ephemerally and leaves the warm session and record untouched', async (t) => {
  const { config, acpStartups, acpPrompts } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const first = await collect(adapter, {
    sessionId: 'acp-compaction',
    model: 'gemini-4-neon',
    messages: [user('first')],
    tools: TOOLS,
  })
  const before = { ...adapter.store.get('acp-compaction') }
  const launchesBefore = acpStartups().filter((call) => call.method === 'argv').length

  const summary = await collect(adapter, {
    sessionId: 'acp-compaction',
    purpose: 'compaction',
    model: 'gemini-4-neon',
    messages: [user('first'), assistant(textOf(first)), user('Summarize the conversation so far.')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(summary), { kind: 'stop' })
  assert.equal(
    acpStartups().filter((call) => call.method === 'argv').length,
    launchesBefore + 1,
    'compaction never runs inside the warm conversation',
  )
  const prompts = acpPrompts().map((entry) => blocksText(entry.prompt))
  assert.equal(prompts.length, 2, 'the compaction prompt was the only new prompt')
  assert.match(prompts[1], /Summarize the conversation so far/)
  const record = adapter.store.get('acp-compaction')
  assert.equal(record.conversationId, before.conversationId)
  assert.deepEqual(record.seen, before.seen, 'the side call does not mark its messages as seen')
  assert.equal(record.interrupted, before.interrupted)

  const next = await collect(adapter, {
    sessionId: 'acp-compaction',
    model: 'gemini-4-neon',
    messages: [
      user('first'),
      assistant(textOf(first)),
      user('Summarize the conversation so far.'),
      assistant(textOf(summary)),
      user('follow up'),
    ],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(next), { kind: 'stop' })
  assert.equal(
    acpStartups().filter((call) => call.method === 'argv').length,
    launchesBefore + 1,
    'the warm main process is still the one serving the next turn',
  )
  assert.equal(adapter.store.get('acp-compaction').conversationId, before.conversationId)
})

test('a failed compaction never pollutes the warm conversation', async (t) => {
  const { config, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const first = await collect(adapter, {
    sessionId: 'acp-compaction-fail',
    model: 'gemini-4-neon',
    messages: [user('first')],
    tools: TOOLS,
  })
  const before = { ...adapter.store.get('acp-compaction-fail') }
  const launchesBefore = acpStartups().filter((call) => call.method === 'argv').length
  process.env.FAKE_ACP_FAIL_PROMPT = '1'
  try {
    await assert.rejects(
      collect(adapter, {
        sessionId: 'acp-compaction-fail',
        purpose: 'compaction',
        model: 'gemini-4-neon',
        messages: [user('first'), assistant(textOf(first)), user('Summarize the conversation so far.')],
        tools: TOOLS,
      }),
    )
  } finally {
    process.env.FAKE_ACP_FAIL_PROMPT = '0'
  }
  assert.deepEqual(adapter.store.get('acp-compaction-fail'), before, 'failed side call did not rewrite the record')
  const next = await collect(adapter, {
    sessionId: 'acp-compaction-fail',
    model: 'gemini-4-neon',
    messages: [user('first'), assistant(textOf(first)), user('follow up')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(next), { kind: 'stop' })
  assert.equal(acpStartups().filter((call) => call.method === 'argv').length, launchesBefore + 1)
  assert.equal(adapter.store.get('acp-compaction-fail').conversationId, before.conversationId)
})

test('an ephemeral setup failure reports the real error and releases resources', async (t) => {
  const { config } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  adapter.hostFetch.ensure = async () => {
    throw new Error('bridge unavailable')
  }
  await assert.rejects(
    collect(adapter, {
      sessionId: 'ephemeral-failure',
      purpose: 'title',
      model: 'gemini-4-neon',
      messages: [user('give this a title')],
    }),
    /bridge unavailable/,
  )
})

test('a changed tool surface restarts the ACP session and resumes the conversation', async (t) => {
  const { config, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const first = await collect(adapter, {
    sessionId: 'acp-tools-fingerprint',
    model: 'gemini-4-neon',
    messages: [user('first')],
    tools: TOOLS,
  })
  const conversationId = adapter.store.get('acp-tools-fingerprint').conversationId
  const launchesBefore = acpStartups().filter((call) => call.method === 'argv').length
  const changed = [{ ...TOOLS[0], description: 'Changed description' }]
  const second = await collect(adapter, {
    sessionId: 'acp-tools-fingerprint',
    model: 'gemini-4-neon',
    messages: [user('first'), assistant(textOf(first)), user('second')],
    tools: changed,
  })
  assert.deepEqual(finishOf(second), { kind: 'stop' })
  assert.equal(acpStartups().filter((call) => call.method === 'argv').length, launchesBefore + 1)
  assert.ok(
    acpStartups().some((call) => call.method === 'session/resume' && call.sessionId === conversationId),
    'the changed surface resumes the same agy conversation',
  )
})

test('the acp transport resumes a recorded conversation after a restart', async (t) => {
  const { config, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const first = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const reply = textOf(
    await collect(first, {
      sessionId: 'acp-resume',
      model: 'gemini-4-neon',
      messages: [user('remember this')],
    }),
  )
  const conversationId = first.store.get('acp-resume').conversationId
  await first.dispose()
  const before = acpStartups().length

  const second = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const resumed = await collect(second, {
    sessionId: 'acp-resume',
    model: 'gemini-4-neon',
    messages: [user('remember this'), assistant(reply), user('recall it')],
  })
  assert.deepEqual(finishOf(resumed), { kind: 'stop' })
  const calls = acpStartups()
    .slice(before)
    .filter((call) => call.method !== 'argv')
  assert.ok(calls.some((call) => call.method === 'session/resume' && call.sessionId === conversationId))
  assert.equal(calls.some((call) => call.method === 'session/new'), false)
})

test('ephemeral acp calls still write the permissions settings file', async (t) => {
  const { config, dir, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const settingsPath = join(dir, 'gemini-home', 'antigravity-cli', 'dsh-antigravity-native', 'settings.json')
  assert.equal(existsSync(settingsPath), false)
  const chunks = await collect(adapter, {
    sessionId: 'acp-ephemeral',
    purpose: 'title',
    model: 'gemini-4-neon',
    messages: [user('give this a title')],
  })
  assert.deepEqual(finishOf(chunks), { kind: 'stop' })
  const doc = JSON.parse(readFileSync(settingsPath, 'utf8'))
  assert.equal(doc.agentMode, '')
  assert.deepEqual(doc.permissions.allow, [
    'mcp(dsh-harness/*)',
    `read_file(${join(dir, 'gemini-home', 'antigravity-cli', 'mcp')})`,
  ])
  assert.ok(acpStartups().some((call) => call.method === 'argv' && call.argv.includes('--cli_dir_name')))
})

test('the acp settings path honors flag aliases and an absolute app-data dir', async (t) => {
  const { config, dir } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const appData = join(dir, 'absolute-app-data')
  const adapter = adapterFor(
    config({
      transport: 'acp',
      executable: FAKE_ACP,
      extraArgs: ['--gemini_dir', join(dir, 'gemini-alias'), '--app_data_dir', appData],
    }),
    t,
  )
  await collect(adapter, {
    sessionId: 'acp-path-alias',
    model: 'gemini-4-neon',
    messages: [user('hi')],
  })
  const settings = join(appData, 'dsh-antigravity-native', 'settings.json')
  assert.equal(existsSync(settings), true)
  const doc = JSON.parse(readFileSync(settings, 'utf8'))
  assert.equal(doc.agentMode, '')
  assert.deepEqual(doc.permissions.allow, ['mcp(dsh-harness/*)', `read_file(${join(appData, 'mcp')})`])
})

test('an ACP switch back to auto relaunches so agy picks its default model', async (t) => {
  const { config, acpStartups } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const first = await collect(adapter, {
    sessionId: 'acp-auto-switch',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    messages: [user('first')],
  })
  const second = await collect(adapter, {
    sessionId: 'acp-auto-switch',
    model: 'auto',
    messages: [user('first'), assistant(textOf(first)), user('second')],
  })
  assert.deepEqual(finishOf(second), { kind: 'stop' })
  const launches = acpStartups().filter((call) => call.method === 'argv')
  assert.equal(launches.length, 2, 'auto has no model id to select in-session')
  const setModels = acpStartups().filter((call) => call.method === 'session/set_model')
  assert.equal(setModels.length, 1, 'only the first process selected a model; the auto relaunch sends none')
})

test('a changed launch fact or system prompt restarts and replays the right system', async (t) => {
  const { config, startups } = sandbox(t)
  const cfg = config()
  const adapter = adapterFor(cfg, t)
  const first = await collect(adapter, {
    sessionId: 'launch-facts',
    model: 'gemini-test',
    system: 'SYS-ONE',
    messages: [user('hello')],
    tools: TOOLS,
  })
  cfg.cliDirName = 'moved-cli-dir'
  cfg.autoCompactOverride = '90%'
  const second = await collect(adapter, {
    sessionId: 'launch-facts',
    model: 'gemini-test',
    system: 'SYS-ONE',
    messages: [user('hello'), assistant(textOf(first)), user('next')],
    tools: TOOLS,
  })
  const launches = startups()
  assert.equal(launches.length, 2, 'cliDirName/autoCompact changes relaunch')
  assert.equal(launches[1].conversation, adapter.store.get('launch-facts').conversationId, 'same conversation resumed')
  assert.equal(launches[1].autoCompact, '90%')
  assert.deepEqual(finishOf(second), { kind: 'stop' })

  const third = await collect(adapter, {
    sessionId: 'launch-facts',
    model: 'gemini-test',
    system: 'SYS-TWO',
    messages: [user('hello'), assistant(textOf(first)), assistant(textOf(second)), user('again')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(third), { kind: 'stop' })
  const after = startups()
  assert.equal(after.length, 3, 'a system change relaunches')
  assert.equal(after[2].conversation, null, 'a changed system cannot resume: replay fresh')
  const record = adapter.store.get('launch-facts')
  const state = JSON.parse(
    readFileSync(join(process.env.FAKE_AGY_STATE, `conversation-${record.conversationId}.json`), 'utf8'),
  )
  assert.ok(state.lastPrompt.includes('SYS-TWO'), 'the new system prompt was delivered')
  assert.ok(state.lastPrompt.includes('again'), 'the fresh replay includes the current user message')
})

test('a failed launch cleans up its listening socket', async (t) => {
  const { config, dir } = sandbox(t)
  const fail = join(dir, 'fail-agy.sh')
  writeFileSync(fail, '#!/bin/sh\nexit 1\n')
  chmodSync(fail, 0o755)
  const adapter = adapterFor(config({ executable: fail }), t)
  await assert.rejects(
    collect(adapter, {
      sessionId: 'launch-fail',
      model: 'gemini-test',
      messages: [user('hi')],
      tools: TOOLS,
    }),
  )
  const stateDir = join(process.env.DSH_HOME, 'state', 'antigravity-native')
  if (existsSync(stateDir)) {
    assert.deepEqual(readdirSync(stateDir).filter((name) => name.endsWith('.sock')), [])
  }
  assert.equal(adapter.entries.get('launch-fail')?.process, undefined)
})

test('the acp transport splits a large fresh replay into acknowledged context steps', async (t) => {
  const { config, acpPrompts } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const oldTurn = `OLD-START ${'x'.repeat(150_000)} OLD-END`
  const messages = [user(oldTurn), assistant('old reply'), user('question now')]
  const chunks = await collect(adapter, {
    sessionId: 'acp-replay-chunks',
    model: 'gemini-4-neon',
    messages,
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(chunks), { kind: 'stop' })

  const prompts = acpPrompts().map((entry) => entry.prompt)
  assert.equal(prompts.length, 3, 'two context chunks then the real request')
  for (const prompt of prompts.slice(0, -1)) {
    const text = blocksText(prompt)
    assert.match(text, /<conversation-context part="\d+\/\d+">/)
    assert.match(text, /Reply with exactly: ACK/)
  }
  const replayed = prompts.slice(0, -1).map(blocksText).join('')
  assert.ok(replayed.includes('OLD-START'))
  assert.ok(replayed.includes('OLD-END'))
  const final = blocksText(prompts.at(-1))
  assert.equal(final, 'question now', 'the actual request is its own final prompt')

  const next = await collect(adapter, {
    sessionId: 'acp-replay-chunks',
    model: 'gemini-4-neon',
    messages: [...messages, assistant(textOf(chunks)), user('follow-up')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(next), { kind: 'stop' })
  const after = acpPrompts()
  assert.equal(after.length, 4, 'a resumed conversation does not replay the old history')
  assert.equal(blocksText(after.at(-1).prompt), 'follow-up')
})

test('the stream-json transport splits a large fresh replay into acknowledged context steps', async (t) => {
  const { config, agyPrompts } = sandbox(t)
  const adapter = adapterFor(config(), t)
  const oldTurn = `OLD-START ${'x'.repeat(150_000)} OLD-END`
  const messages = [user(oldTurn), assistant('old reply'), user('stream-current')]
  const first = await collect(adapter, {
    sessionId: 'stream-replay-chunks',
    model: 'gemini-test',
    messages,
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(first), { kind: 'stop' })
  const prompts = agyPrompts().map((entry) => entry.prompt)
  assert.equal(prompts.length, 3)
  for (const prompt of prompts.slice(0, -1)) {
    assert.match(prompt, /<conversation-context part="\d+\/\d+">/)
    assert.match(prompt, /Reply with exactly: ACK/)
  }
  assert.ok(prompts.slice(0, -1).join('').includes('OLD-END'))
  assert.equal(prompts.at(-1), 'stream-current')

  await collect(adapter, {
    sessionId: 'stream-replay-chunks',
    model: 'gemini-test',
    messages: [...messages, assistant(textOf(first)), user('again')],
    tools: TOOLS,
  })
  const after = agyPrompts().map((entry) => entry.prompt)
  assert.equal(after.length, 4)
  assert.equal(after.at(-1), 'again')
})

test('a failed chunked acp replay clears the record so the next attempt replays fresh', async (t) => {
  const { config, acpPrompts, acpStartups } = sandbox(t, {
    FAKE_ACP_SCENARIO: 'thought',
    FAKE_ACP_FAIL_PROMPT: '2',
  })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const oldTurn = `OLD-START ${'x'.repeat(150_000)} OLD-END`
  const messages = [user(oldTurn), assistant('old reply'), user('question now')]
  const options = { sessionId: 'acp-replay-failure', model: 'gemini-4-neon', messages, tools: TOOLS }
  await assert.rejects(collect(adapter, options), /fake prompt failure/)
  assert.equal(adapter.store.get('acp-replay-failure'), undefined, 'a partial chunk replay is not marked seen')

  process.env.FAKE_ACP_FAIL_PROMPT = '0'
  const next = await collect(adapter, options)
  assert.deepEqual(finishOf(next), { kind: 'stop' })
  const calls = acpStartups().map((entry) => entry.method)
  assert.equal(calls.filter((method) => method === 'session/new').length, 2, 'the retry opens a fresh conversation')
  assert.ok(!calls.includes('session/resume'), 'the retry must not resume the incomplete conversation')
  const prompts = acpPrompts().map((entry) => blocksText(entry.prompt))
  assert.equal(prompts.at(-1), 'question now')
})

test('a failed chunked stream-json replay clears the record so the next attempt replays fresh', async (t) => {
  const { config, agyPrompts, startups } = sandbox(t, { FAKE_AGY_FAIL_PROMPT: '2' })
  const adapter = adapterFor(config(), t)
  const oldTurn = `OLD-START ${'x'.repeat(150_000)} OLD-END`
  const messages = [user(oldTurn), assistant('old reply'), user('stream-current')]
  const options = { sessionId: 'stream-replay-failure', model: 'gemini-test', messages, tools: TOOLS }
  await assert.rejects(collect(adapter, options), /fake prompt failure/)
  assert.equal(adapter.store.get('stream-replay-failure'), undefined, 'a partial chunk replay is not marked seen')

  process.env.FAKE_AGY_FAIL_PROMPT = '0'
  const next = await collect(adapter, options)
  assert.deepEqual(finishOf(next), { kind: 'stop' })
  const launched = startups()
  assert.equal(launched.length, 2, 'the retry launches a fresh process')
  assert.equal(launched[1].conversation ?? undefined, undefined, 'the retry must not resume the incomplete conversation')
  assert.equal(agyPrompts().at(-1).prompt, 'stream-current')
})

test('an oversized current request is split across acknowledged parts before the final part', async (t) => {
  const { config, acpPrompts } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const chunks = await collect(adapter, {
    sessionId: 'acp-request-parts',
    model: 'gemini-4-neon',
    messages: [user(`BIG-REQUEST ${'z'.repeat(120_000)}`)],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(chunks), { kind: 'stop' })
  const prompts = acpPrompts().map((entry) => entry.prompt)
  assert.equal(prompts.length, 3, 'system context, first user-message part, final part')
  assert.match(blocksText(prompts[1]), /<user-message-part part="1\/2">/)
  assert.match(blocksText(prompts[2]), /<user-message-part-note>/)
  assert.ok(blocksText(prompts[2]).includes('zzzz'))
})

test('a large fresh context is hydrated into the agy trajectory instead of ACK replay', async (t) => {
  const { dir, config, acpStartups, acpPrompts } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const conversations = join(dir, 'gemini-home', 'antigravity-cli', 'conversations')
  mkdirSync(conversations, { recursive: true })
  const dbPath = join(conversations, 'fake-acp-1.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT);
    CREATE TABLE steps (
      idx INTEGER, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER,
      metadata BLOB, step_payload BLOB, step_format INTEGER
    );
  `)
  db.prepare('INSERT INTO trajectory_meta (trajectory_id) VALUES (?)').run('test-trajectory')
  db.close()

  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const oldTurn = `OLD-CONTEXT ${'x'.repeat(150_000)} OLD-END`
  const chunks = await collect(adapter, {
    sessionId: 'acp-hydrated-context',
    model: 'gemini-4-neon',
    messages: [user(oldTurn), assistant('old reply'), user('fresh request')],
    tools: TOOLS,
  })
  assert.deepEqual(finishOf(chunks), { kind: 'stop' })
  const methods = acpStartups().map((entry) => entry.method)
  assert.equal(methods.filter((method) => method === 'session/new').length, 1)
  assert.equal(methods.filter((method) => method === 'session/resume').length, 1)
  const prompts = acpPrompts().map((entry) => blocksText(entry.prompt))
  assert.equal(prompts.length, 1, 'no ACK replay prompts were sent')
  assert.equal(prompts[0], 'fresh request')
  const check = new DatabaseSync(dbPath)
  try {
    const rows = check.prepare('SELECT step_type, step_payload FROM steps ORDER BY idx').all()
    assert.ok(rows.length >= 2)
    assert.equal(rows[0].step_type, 14)
    assert.ok(rows.some((row) => Buffer.from(row.step_payload).includes('OLD-CONTEXT')))
  } finally {
    check.close()
  }
})

test('a large ephemeral side call hydrates instead of ACK replay', async (t) => {
  const { dir, config, acpStartups, acpPrompts } = sandbox(t, { FAKE_ACP_SCENARIO: 'thought' })
  const conversations = join(dir, 'gemini-home', 'antigravity-cli', 'conversations')
  mkdirSync(conversations, { recursive: true })
  const dbPath = join(conversations, 'fake-acp-1.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT);
    CREATE TABLE steps (
      idx INTEGER, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER,
      metadata BLOB, step_payload BLOB, step_format INTEGER
    );
  `)
  db.prepare('INSERT INTO trajectory_meta (trajectory_id) VALUES (?)').run('test-trajectory')
  db.close()

  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const history = `TIMELINE-HISTORY ${'y'.repeat(150_000)} END`
  const chunks = await collect(adapter, {
    sessionId: 'timeline-session',
    purpose: 'timeline-report',
    model: 'gemini-4-neon',
    messages: [user(history), assistant('prior answer'), user('summarize the timeline')],
    tools: [],
  })
  assert.deepEqual(finishOf(chunks), { kind: 'stop' })
  const methods = acpStartups().map((entry) => entry.method)
  assert.equal(methods.filter((method) => method === 'session/new').length, 1)
  assert.equal(methods.filter((method) => method === 'session/resume').length, 1)
  const prompts = acpPrompts().map((entry) => blocksText(entry.prompt))
  assert.equal(prompts.length, 1, 'the side call sent no ACK replay prompts')
  assert.equal(prompts[0], 'summarize the timeline')
  const check = new DatabaseSync(dbPath)
  try {
    assert.equal(check.prepare('SELECT count(*) AS count FROM steps').get().count, 2)
  } finally {
    check.close()
  }
})

test('a tool call agy runs without a model call reports a context estimate and fits agy inline cap', async (t) => {
  const { config, dir, acpToolResults } = sandbox(t, {
    FAKE_ACP_SCENARIO: 'tool-pair',
    FAKE_ACP_TOOL_ARGS: JSON.stringify({ command: 'cat big.log' }),
  })
  const adapter = new AntigravityAdapter({
    config: config({ transport: 'acp', executable: FAKE_ACP }),
    ctx: { get: () => undefined },
    contextEstimates: true,
  })
  t.after(() => adapter.dispose())
  const base = { sessionId: 'pair-1', model: 'gemini-4-neon', tools: TOOLS }
  const first = await collect(adapter, { ...base, messages: [user('read the log twice')] })
  const [call1] = toolCallsOf(first)
  assert.equal(first.filter((chunk) => chunk.type === 'context-estimate').length, 0, 'a step with a model call reports real usage')
  assert.ok(first.some((chunk) => chunk.type === 'usage'))
  const conversationId = adapter.entries.get('pair-1').process.session.conversationId

  // A 30 KB result: agy would replace all of it with a spill-file pointer.
  const big = Array.from({ length: 500 }, (_, i) => `line ${String(i).padStart(4, '0')} ${'x'.repeat(50)}`).join('\n')
  const history1 = [
    user('read the log twice'),
    assistantToolCall(call1.id, 'bash', { command: 'cat big.log' }),
    toolResult(call1.id, big),
  ]
  const second = await collect(adapter, { ...base, messages: history1 })
  const [call2] = toolCallsOf(second)
  assert.ok(call2 !== undefined && call2.id !== call1.id, 'agy announces the second call')
  assert.equal(second.filter((chunk) => chunk.type === 'usage').length, 0, 'no model call ran, so no real usage')
  const estimates = second.filter((chunk) => chunk.type === 'context-estimate')
  assert.equal(estimates.length, 1, 'the continuation reports where the context stands')

  const delivered = acpToolResults()[0]
  const deliveredText = (delivered.content ?? delivered.result?.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('')
  assert.ok(Buffer.byteLength(deliveredText) <= 9_600, `delivered ${Buffer.byteLength(deliveredText)} bytes`)
  assert.match(deliveredText, /Output truncated for the Antigravity MCP bridge/)
  const saved = /saved at (\S+?);/.exec(deliveredText)?.[1]
  // agy only lets a conversation read_file its own brain directory.
  assert.ok(saved?.startsWith(join(dir, 'gemini-home', 'antigravity-cli', 'brain', conversationId, 'dsh-tool-output')), saved)
  assert.equal(readFileSync(saved, 'utf8'), big, 'the full output is kept for read_file')
  // THOUGHT_USAGE in the fake: prompt 100, output 20, plus the delivered result.
  assert.equal(estimates[0].cachedTokens, 100)
  assert.equal(estimates[0].promptTokens, 120 + Math.ceil(deliveredText.length / 4))

  const third = await collect(adapter, {
    ...base,
    messages: [...history1, assistantToolCall(call2.id, 'bash', { command: 'cat big.log' }), toolResult(call2.id, 'short')],
  })
  assert.match(textOf(third), /twice/)
  assert.equal(third.filter((chunk) => chunk.type === 'context-estimate').length, 0)
  assert.ok(third.some((chunk) => chunk.type === 'usage'), 'the next model call reports real usage again')
})

test('the direct (non-wire) adapter never emits context estimates', async (t) => {
  const { config } = sandbox(t, { FAKE_ACP_SCENARIO: 'tool-pair', FAKE_ACP_TOOL_ARGS: '{}' })
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  const base = { sessionId: 'pair-2', model: 'gemini-4-neon', tools: TOOLS }
  const first = await collect(adapter, { ...base, messages: [user('go')] })
  const [call1] = toolCallsOf(first)
  const second = await collect(adapter, {
    ...base,
    messages: [user('go'), assistantToolCall(call1.id, 'bash', {}), toolResult(call1.id, 'ok')],
  })
  assert.equal(toolCallsOf(second).length, 1)
  assert.equal(second.filter((chunk) => chunk.type === 'context-estimate').length, 0)
})

test('by default DSH sees the true window agy reports, uncapped', async (t) => {
  const { config } = sandbox(t)
  const adapter = adapterFor(config({ transport: 'acp', executable: FAKE_ACP }), t)
  assert.equal(adapter.catalog.maxContextWindow, 0, 'no advertised-window cap by default')
  await collect(adapter, { sessionId: 'window-1', model: 'gemini-test', messages: [user('hi')], tools: TOOLS })
  // The fake reports `size: 1048576` in its usage_update, as agy does.
  assert.equal((await adapter.catalog.get('gemini-test')).contextWindow, 1_048_576)
  adapter.catalog.setContextWindow('claude-test', 1_000_000)
  assert.equal((await adapter.catalog.get('claude-test')).contextWindow, 1_000_000)
})

test('a middleware nudge after a large tool result stays inline instead of spilling with the result', async (t) => {
  const { config, acpToolResults } = sandbox(t, {
    FAKE_ACP_SCENARIO: 'tool-pair',
    FAKE_ACP_TOOL_ARGS: JSON.stringify({ command: 'cat big.log' }),
  })
  const adapter = new AntigravityAdapter({
    config: config({ transport: 'acp', executable: FAKE_ACP }),
    ctx: { get: () => undefined },
    contextEstimates: true,
  })
  t.after(() => adapter.dispose())
  const base = { sessionId: 'pair-nudge', model: 'gemini-4-neon', tools: TOOLS }
  const first = await collect(adapter, { ...base, messages: [user('read the log twice')] })
  const [call1] = toolCallsOf(first)
  const big = Array.from({ length: 500 }, (_, i) => `line ${String(i).padStart(4, '0')} ${'x'.repeat(50)}`).join('\n')
  const catalog = user('skill catalog entry '.repeat(1000))
  // Real bili nudges are about 9.6 KB: request first, fixed rules, ranges last.
  const nudge = user(`This is an efficiency nudge to compress early.\n${'- fixed rule text\n'.repeat(500)}Compressible ranges (1, oldest first):\n  m00001–m00477  478 msgs`)
  await collect(adapter, {
    ...base,
    messages: [
      user('read the log twice'),
      assistantToolCall(call1.id, 'bash', { command: 'cat big.log' }),
      toolResult(call1.id, big),
      catalog,
      nudge,
    ],
  })
  const delivered = acpToolResults()[0]
  const text = (delivered.content ?? delivered.result?.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('')
  assert.match(text, /efficiency nudge to compress early/, 'the nudge request reaches the model inline')
  assert.match(text, /m00001–m00477 {2}478 msgs/, 'the ranges reach the model inline')
  assert.match(text, /Output truncated for the Antigravity MCP bridge/)
  assert.match(text, /Harness context \(\d+ bytes\) is too large to show inline/)
  assert.ok(Buffer.byteLength(text) <= 10_240, `delivered ${Buffer.byteLength(text)} bytes`)
})
