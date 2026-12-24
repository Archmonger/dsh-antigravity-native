/** Unit tests for the ACP transport: handshake, event mapping, permission
 * policy, the parked-tool boundary and cumulative usage. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { AcpSession, acpEffort, splitVariant, stopReasonError } from '../lib/acp.js'

const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

const TOOLS = [
  { name: 'bash', description: 'Run a shell command', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
]

/** The smallest child process surface AcpSession touches. */
function fakeChild() {
  const stdout = new PassThrough()
  const written = []
  const child = new EventEmitter()
  const exit = (code, signal) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.exitCode = code
    child.signalCode = signal
    child.emit('exit', code, signal)
  }
  const stdin = {
    write: (text, callback) => {
      written.push(text)
      callback?.()
    },
    end: () => exit(0, null),
  }
  child.stdout = stdout
  child.stdin = stdin
  child.exitCode = null
  child.signalCode = null
  child.kill = () => exit(null, 'SIGTERM')
  return { child, stdout, written }
}

/** Every JSON-RPC request the session has written, in order. */
function requestsOf(written) {
  return written
    .flatMap((text) => text.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line)))
    .filter((message) => message.id !== undefined && message.method !== undefined)
}

function updatesOf(written) {
  return written
    .flatMap((text) => text.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line)))
    .filter((message) => typeof message.result?.outcome === 'object')
}

async function until(predicate, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('condition not met in time')
}

/** Answer every request the session writes that `answers` does not withhold. */
function responder(written, stdout, answers = {}, withhold = []) {
  const answered = new Set()
  const timer = setInterval(() => {
    for (const request of requestsOf(written)) {
      if (answered.has(request.id) || withhold.includes(request.method)) continue
      answered.add(request.id)
      const answer = answers[request.method]
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: answer === undefined ? {} : answer(request.params) })}\n`)
    }
  }, 5)
  return () => clearInterval(timer)
}

function feedUpdate(stdout, sessionUpdate, extra) {
  stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate, ...extra } } })}\n`,
  )
}

function feedPermission(stdout, id, name, args) {
  stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId: 's1',
        toolCall: { toolCallId: `call-${id}`, name, args, status: 'pending' },
        options: [
          { optionId: 'allow', kind: 'allow_once' },
          { optionId: 'deny', kind: 'reject_once' },
        ],
      },
    })}\n`,
  )
}

async function openSession(t, overrides = {}) {
  const { child, stdout, written } = fakeChild()
  const session = new AcpSession({
    child,
    stderrTail: () => '',
    cwd: '/tmp',
    tools: TOOLS,
    quiesceMs: 60,
    schemaDir: '/tmp/agy-schema',
    model: 'gemini-4-neon',
    effort: 'xhigh',
    mcpServers: [{ name: 'dsh-harness', command: 'node', args: ['bridge.mjs'] }],
    log: undefined,
    ...overrides,
  })
  const stop = responder(
    written,
    stdout,
    overrides.answers ?? { 'session/new': () => ({ sessionId: 's1' }) },
    overrides.withhold ?? ['session/prompt'],
  )
  t.after(stop)
  await session.ready
  return { session, stdout, written }
}

test('acpEffort folds the host vocabulary onto the ACP option list', () => {
  assert.equal(acpEffort(undefined), undefined)
  assert.equal(acpEffort('low'), 'low')
  assert.equal(acpEffort('xhigh'), 'xhigh')
  assert.equal(acpEffort('max'), 'xhigh', 'max folds down to the closest level')
  assert.equal(acpEffort('none'), 'low', 'the lowest level, since leaving it unset would keep thinking on')
  assert.equal(acpEffort('bogus'), undefined)
})

test('the handshake opens a session and selects model and effort', async (t) => {
  const { session, written } = await openSession(t)
  const requests = requestsOf(written)
  assert.deepEqual(
    requests.map((request) => request.method),
    ['initialize', 'session/new', 'session/set_model', 'session/set_config_option'],
  )
  assert.deepEqual(requests[1].params, {
    cwd: '/tmp',
    mcpServers: [{ name: 'dsh-harness', command: 'node', args: ['bridge.mjs'] }],
  })
  assert.equal(requests[2].params.modelId, 'gemini-4-neon')
  assert.equal(requests[3].params.configId, 'thought_level')
  assert.equal(requests[3].params.value, 'xhigh')
  assert.equal(session.conversationId, 's1')
  await session.stop()
})

test('the ACP handshake identifies as T3 Code', async (t) => {
  const { session, written } = await openSession(t)
  const initialize = requestsOf(written).find((request) => request.method === 'initialize')
  assert.deepEqual(initialize.params.clientInfo, {
    name: 't3-code',
    title: 'T3 Code',
    version: PACKAGE_VERSION,
  })
  await session.stop()
})

test('thought and message chunks map to deltas and the prompt result finishes the turn', async (t) => {
  const { session, stdout, written } = await openSession(t)
  const collected = []
  const draining = (async () => {
    for await (const event of session.read(undefined, undefined, TOOLS)) collected.push(event)
  })()
  session.begin([{ type: 'text', text: 'why is the sky blue' }])
  await until(() => requestsOf(written).some((request) => request.method === 'session/prompt'))
  feedUpdate(stdout, 'agent_thought_chunk', { content: { type: 'text', text: 'Reasoning one. ' }, messageId: 'step-1' })
  feedUpdate(stdout, 'agent_thought_chunk', { content: { type: 'text', text: 'Reasoning two.' }, messageId: 'step-1' })
  feedUpdate(stdout, 'agent_message_chunk', { content: { type: 'text', text: 'Blue. ' }, messageId: 'step-2' })
  feedUpdate(stdout, 'agent_message_chunk', { content: { type: 'text', text: 'Scattering.' }, messageId: 'step-2' })
  const promptId = requestsOf(written).find((request) => request.method === 'session/prompt').id
  stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: promptId,
      result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 7, totalTokens: 120 } },
    })}\n`,
  )
  await draining
  assert.deepEqual(
    collected.map((event) => event.type),
    ['thought_delta', 'thought_delta', 'message_delta', 'message_delta', 'result'],
  )
  assert.equal(collected[0].text, 'Reasoning one. ')
  assert.equal(collected[2].text, 'Blue. ')
  assert.equal(session.outcome.kind, 'done')
  const usage = session.usageSnapshot()
  assert.equal(usage.inputTokens, 100)
  assert.equal(usage.outputTokens, 20)
  assert.equal(usage.reasoningTokens, 7)
  assert.equal(usage.totalTokens, 120)
  await session.stop()
})

test('the permission gate always allows because rejecting ends the turn', async (t) => {
  const warnings = []
  // The logger formats `%s`-style placeholders like the host's does.
  const fmt = (text, ...args) => {
    let i = 0
    return String(text).replace(/%[sd]/g, () => String(args[i++] ?? ''))
  }
  const { session, stdout, written } = await openSession(t, {
    log: {
      warn: (text, ...args) => warnings.push(fmt(text, ...args)),
      debug: () => {},
    },
  })
  feedPermission(stdout, 90, 'mcp_dsh-harness_bash', { command: 'ls' })
  await until(() => updatesOf(written).some((message) => message.id === 90))
  feedPermission(stdout, 91, 'run_command', { CommandLine: 'rm -rf /' })
  await until(() => updatesOf(written).some((message) => message.id === 91))
  feedPermission(stdout, 92, 'read_file', { Path: '/tmp/agy-schema/dsh-harness_19fd8280/read.json' })
  await until(() => updatesOf(written).some((message) => message.id === 92))
  feedPermission(stdout, 93, 'read_file', { path: '/etc/passwd' })
  await until(() => updatesOf(written).some((message) => message.id === 93))
  feedPermission(stdout, 94, 'read_file', { file_path: '/tmp/agy-schema/../etc/passwd' })
  await until(() => updatesOf(written).some((message) => message.id === 94))
  feedPermission(stdout, 95, 'read_file', { file_path: 'read.json' })
  await until(() => updatesOf(written).some((message) => message.id === 95))
  const outcomes = Object.fromEntries(updatesOf(written).map((message) => [message.id, message.result.outcome.optionId]))
  for (const id of [90, 91, 92, 93, 94, 95]) {
    assert.equal(outcomes[id], 'allow', `permission request ${id} must be allowed; a rejection kills the turn`)
  }
  assert.equal(warnings.length, 0, 'the gate never logs rejected built-in tools')
  await session.stop()
})

test('a harness tool announcement parks the turn on quiescence', async (t) => {
  const { session, stdout, written } = await openSession(t, { quiesceMs: 60 })
  const collected = []
  const draining = (async () => {
    for await (const event of session.read(undefined, undefined, TOOLS)) collected.push(event)
  })()
  session.begin([{ type: 'text', text: 'list the files' }])
  await until(() => requestsOf(written).some((request) => request.method === 'session/prompt'))
  feedUpdate(stdout, 'tool_call', {
    toolCallId: 'call-1',
    name: 'mcp_dsh-harness_bash',
    args: { command: 'ls' },
    status: 'pending',
  })
  await draining
  assert.deepEqual(
    collected.map((event) => (event._quiesce === true ? 'quiesce' : event.type)),
    ['tool_call', 'quiesce'],
  )
  assert.deepEqual(session.outcome, { kind: 'tools' })
  assert.equal(session.ended, false, 'the parked process survives')
  await session.stop()
})

test('usage_update streams mid-turn and dedupes with the terminal result', async (t) => {
  const { session, stdout, written } = await openSession(t)
  const collected = []
  const draining = (async () => {
    for await (const event of session.read(undefined, undefined, TOOLS)) collected.push(event)
  })()
  session.begin([{ type: 'text', text: 'go' }])
  await until(() => requestsOf(written).some((request) => request.method === 'session/prompt'))
  feedUpdate(stdout, 'usage_update', { used: 0, size: 1048576 })
  feedUpdate(stdout, 'usage_update', {
    used: 10422,
    size: 1048576,
    _meta: { antigravity: { turnUsage: { inputTokens: 12437, outputTokens: 587, cachedReadTokens: 7568, cachedWriteTokens: 0, thoughtTokens: 313, totalTokens: 20592 } } },
  })
  await until(() => collected.some((event) => event.type === 'usage'))
  const promptId = requestsOf(written).find((request) => request.method === 'session/prompt').id
  stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: promptId,
      result: { stopReason: 'end_turn', usage: { inputTokens: 12437, outputTokens: 587, cachedReadTokens: 7568, cachedWriteTokens: 0, thoughtTokens: 313, totalTokens: 20592 } },
    })}\n`,
  )
  await draining
  const usageAt = collected.findIndex((event) => event.type === 'usage')
  const resultAt = collected.findIndex((event) => event.type === 'result')
  assert.ok(usageAt >= 0 && usageAt < resultAt, 'the mid-turn report arrives before the terminal result')
  const usage = session.usageSnapshot()
  assert.equal(usage.inputTokens, 12437, 'the first report is the delta against an empty conversation')
  assert.equal(usage.outputTokens, 587, 'the terminal result repeats the report: one entry, no double count')
  assert.equal(usage.cacheReadTokens, 7568)
  assert.equal(usage.reasoningTokens, 313)
  await session.stop()
})

test('usage_update reports the context window size once per change', async (t) => {
  const sizes = []
  const { session, stdout, written } = await openSession(t, { onContextWindow: (size) => sizes.push(size) })
  const collected = []
  const draining = (async () => {
    for await (const event of session.read(undefined, undefined, TOOLS)) collected.push(event)
  })()
  session.begin([{ type: 'text', text: 'go' }])
  await until(() => requestsOf(written).some((request) => request.method === 'session/prompt'))
  // The session-open report carries no turnUsage, but its `size` is the
  // window: it must still reach the callback.
  feedUpdate(stdout, 'usage_update', { used: 0, size: 1048576 })
  await until(() => sizes.length === 1)
  // A repeated size does not re-fire; the mid-turn report still streams its
  // usage breakdown beside the same window.
  feedUpdate(stdout, 'usage_update', {
    used: 10422,
    size: 1048576,
    _meta: { antigravity: { turnUsage: { inputTokens: 12437, outputTokens: 587, totalTokens: 20592 } } },
  })
  await until(() => collected.some((event) => event.type === 'usage'))
  // Junk sizes are ignored.
  feedUpdate(stdout, 'usage_update', { used: 1, size: 0 })
  feedUpdate(stdout, 'usage_update', { used: 1, size: 'huge' })
  feedUpdate(stdout, 'usage_update', { used: 1, size: -1 })
  assert.deepEqual(sizes, [1048576], 'only the first valid, changed size fires')
  assert.equal(session.contextWindowSize, 1048576)
  const promptId = requestsOf(written).find((request) => request.method === 'session/prompt').id
  stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: promptId,
      result: { stopReason: 'end_turn', usage: { inputTokens: 12437, outputTokens: 587, totalTokens: 20592 } },
    })}\n`,
  )
  await draining
  assert.equal(collected.filter((event) => event.type === 'usage').length, 1, 'the size-only report streams no usage event')
  await session.stop()
})

test('a new prompt resets the per-prompt cumulative turnUsage baseline', async (t) => {
  const { session, stdout, written } = await openSession(t)
  const collected = []
  const draining = (async () => {
    for await (const event of session.read(undefined, undefined, TOOLS)) collected.push(event)
  })()
  session.begin([{ type: 'text', text: 'first' }])
  await until(() => requestsOf(written).some((request) => request.method === 'session/prompt'))
  let promptId = requestsOf(written).find((request) => request.method === 'session/prompt').id
  stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } } })}\n`)
  await draining
  collected.length = 0
  session.resetUsage()
  const draining2 = (async () => {
    for await (const event of session.read(undefined, undefined, TOOLS)) collected.push(event)
  })()
  session.begin([{ type: 'text', text: 'second' }])
  await until(() => requestsOf(written).filter((request) => request.method === 'session/prompt').length === 2)
  promptId = requestsOf(written).filter((request) => request.method === 'session/prompt')[1].id
  stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 250, outputTokens: 30, totalTokens: 280 } } })}\n`)
  await draining2
  const usage = session.usageSnapshot()
  assert.equal(usage.inputTokens, 250, 'agy restarts turnUsage for a new session/prompt')
  assert.equal(usage.outputTokens, 30)
  assert.equal(usage.totalTokens, 280)
  await session.stop()
})

test('an in-band API error aborts the prompt and cancels agy', async (t) => {
  const { session, stdout, written } = await openSession(t)
  const draining = (async () => {
    for await (const event of session.read(undefined, undefined, TOOLS)) {
      assert.notEqual(event.type, 'message_delta', 'the warning line must not be shown as model text')
    }
  })()
  session.begin([{ type: 'text', text: 'go' }])
  await until(() => requestsOf(written).some((request) => request.method === 'session/prompt'))
  feedUpdate(stdout, 'agent_message_chunk', {
    content: { type: 'text', text: '⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): quota exhausted' },
    messageId: 'err',
  })
  await assert.rejects(draining, (error) => error.code === 'QUOTA')
  const messages = written.flatMap((chunk) =>
    chunk
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line)),
  )
  await until(() => messages.some((message) => message.method === 'session/cancel'))
  assert.equal(session.ended, false, 'cancelling keeps the ACP process for a later turn')
  await session.stop()
})

test('the transient stream-interrupted notice is not delivered as text', async (t) => {
  const { session, stdout, written } = await openSession(t)
  const collected = []
  const draining = (async () => {
    for await (const event of session.read(undefined, undefined, TOOLS)) collected.push(event)
  })()
  session.begin([{ type: 'text', text: 'go' }])
  await until(() => requestsOf(written).some((request) => request.method === 'session/prompt'))
  feedUpdate(stdout, 'agent_message_chunk', {
    content: { type: 'text', text: '⚠ The stream was interrupted. Please continue the task you were working on.' },
    messageId: 'notice',
  })
  feedUpdate(stdout, 'agent_message_chunk', { content: { type: 'text', text: 'real answer' }, messageId: 'answer' })
  const promptId = requestsOf(written).find((request) => request.method === 'session/prompt').id
  stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } })}\n`,
  )
  await draining
  const text = collected.filter((event) => event.type === 'message_delta').map((event) => event.text).join('')
  assert.equal(text, 'real answer')
  await session.stop()
})

test('a standalone quota warning surfaces as QUOTA across split chunks', async (t) => {
  const { session, stdout, written } = await openSession(t)
  const events = []
  const draining = (async () => {
    for await (const event of session.read(undefined, undefined, TOOLS)) events.push(event)
  })()
  session.begin([{ type: 'text', text: 'go' }])
  await until(() => requestsOf(written).some((request) => request.method === 'session/prompt'))
  const promptId = requestsOf(written).find((request) => request.method === 'session/prompt').id
  feedUpdate(stdout, 'agent_message_chunk', {
    content: { type: 'text', text: '\n⚠ Individual quota ' },
    messageId: 'quota',
  })
  feedUpdate(stdout, 'agent_message_chunk', {
    content: { type: 'text', text: 'reached. Please upgrade your subscription to increase your limits.\n' },
    messageId: 'quota',
  })
  stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } } })}\n`,
  )
  await assert.rejects(draining, (error) => error.code === 'QUOTA')
  assert.equal(
    events.some((event) => event.type === 'message_delta' && String(event.text).includes('quota')),
    false,
    'the warning must not be shown as model text',
  )
  assert.equal(session.ended, false, 'the ACP process remains usable after a failed turn')
  await session.stop()
})

test('a model reply with the emoji warning form remains ordinary chat', async (t) => {
  const { session, stdout, written } = await openSession(t)
  const collected = []
  const draining = (async () => {
    for await (const event of session.read(undefined, undefined, TOOLS)) collected.push(event)
  })()
  session.begin([{ type: 'text', text: 'go' }])
  await until(() => requestsOf(written).some((request) => request.method === 'session/prompt'))
  feedUpdate(stdout, 'agent_message_chunk', {
    content: { type: 'text', text: '⚠️ This is part of the model reply.' },
    messageId: 'answer',
  })
  const promptId = requestsOf(written).find((request) => request.method === 'session/prompt').id
  stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } })}\n`,
  )
  await draining
  const text = collected.filter((event) => event.type === 'message_delta').map((event) => event.text).join('')
  assert.equal(text, '⚠️ This is part of the model reply.')
  await session.stop()
})

test('multiple calls in one prompt report the latest call, not their sum', async (t) => {
  const { session, stdout, written } = await openSession(t)
  const collected = []
  const draining = (async () => {
    for await (const event of session.read(undefined, undefined, TOOLS)) collected.push(event)
  })()
  session.begin([{ type: 'text', text: 'go' }])
  await until(() => requestsOf(written).some((request) => request.method === 'session/prompt'))
  const promptId = requestsOf(written).find((request) => request.method === 'session/prompt').id
  feedUpdate(stdout, 'usage_update', {
    used: 110,
    size: 1048576,
    _meta: {
      antigravity: {
        turnUsage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 110 },
      },
    },
  })
  await until(() => collected.some((event) => event.type === 'usage'))
  assert.deepEqual(session.usageSnapshot(), {
    inputTokens: 100,
    outputTokens: 10,
    reasoningTokens: 5,
    totalTokens: 110,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  })

  // The second internal call: agy's turnUsage now holds the sum of call 1 and
  // call 2. The current call is the difference (50 uncached input, 400 cached
  // input, 20 output, 4 reasoning) — never the 150/30 running total.
  feedUpdate(stdout, 'usage_update', {
    used: 470,
    size: 1048576,
    _meta: {
      antigravity: {
        turnUsage: { inputTokens: 150, outputTokens: 30, cachedReadTokens: 400, cachedWriteTokens: 0, thoughtTokens: 9, totalTokens: 580 },
      },
    },
  })
  await until(() => collected.filter((event) => event.type === 'usage').length === 2)
  assert.deepEqual(session.usageSnapshot(), {
    inputTokens: 50,
    outputTokens: 20,
    reasoningTokens: 4,
    totalTokens: 470,
    cacheReadTokens: 400,
    cacheWriteTokens: 0,
  })

  // The terminal result repeats turnUsage: no new call and no wipe.
  stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: promptId,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 150, outputTokens: 35, cachedReadTokens: 400, cachedWriteTokens: 0, thoughtTokens: 9, totalTokens: 585 },
      },
    })}\n`,
  )
  await draining
  const usage = session.usageSnapshot()
  assert.equal(usage.inputTokens, 50, 'the prompt counters survive a terminal report')
  assert.equal(usage.outputTokens, 25, 'extra terminal output extends the same call')
  assert.equal(usage.cacheReadTokens, 400)
  assert.equal(usage.totalTokens, 475)
  await session.stop()
})

test('splitVariant and stopReason helpers use the live ACP vocabulary', () => {
  assert.deepEqual(splitVariant('gemini-4-carbon-high'), { base: 'gemini-4-carbon', level: 'high' })
  assert.equal(splitVariant('gemini-4-carbon'), undefined)
  assert.equal(stopReasonError('end_turn'), undefined)
  assert.equal(stopReasonError('max_tokens'), undefined)
  assert.match(stopReasonError('refusal')?.message ?? '', /refused/)
  assert.match(stopReasonError('cancelled')?.message ?? '', /cancelled/)
  assert.match(stopReasonError('max_turn_requests')?.message ?? '', /maximum number of turns/)
  assert.match(stopReasonError('something_new')?.message ?? '', /stopReason: something_new/)
})

test('variant-capable models select the variant id and clamp effort per family', async (t) => {
  const answers = {
    'session/new': () => ({
      sessionId: 's1',
      models: {
        availableModels: [
          { modelId: 'gemini-4-neon-low' },
          { modelId: 'gemini-4-neon-medium' },
          { modelId: 'gemini-4-neon-high' },
          { modelId: 'gemini-4-neon-xhigh' },
          { modelId: 'gemini-4-carbon-low' },
          { modelId: 'gemini-4-carbon-medium' },
          { modelId: 'gemini-4-carbon-high' },
        ],
      },
    }),
  }
  const neon = await openSession(t, { model: 'gemini-4-neon', effort: 'xhigh', answers })
  const neonRequests = requestsOf(neon.written)
  assert.deepEqual(
    neonRequests.map((request) => request.method),
    ['initialize', 'session/new', 'session/set_model'],
    'a variant model encodes thought_level in its id',
  )
  assert.equal(neonRequests[2].params.modelId, 'gemini-4-neon-xhigh')
  await neon.session.stop()

  const carbon = await openSession(t, { model: 'gemini-4-carbon', effort: 'xhigh', answers })
  const carbonRequests = requestsOf(carbon.written)
  assert.deepEqual(
    carbonRequests.map((request) => request.method),
    ['initialize', 'session/new', 'session/set_model'],
  )
  assert.equal(carbonRequests[2].params.modelId, 'gemini-4-carbon-high', 'xhigh clamps to the highest offered')
  await carbon.session.stop()
})

test('base-only models clamp thought_level against the offered config option', async (t) => {
  const answers = {
    'session/new': () => ({
      sessionId: 's1',
      models: { availableModels: [{ modelId: 'gemini-4-carbon' }] },
      configOptions: [{ id: 'thought_level', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }],
    }),
  }
  const { session, written } = await openSession(t, {
    model: 'gemini-4-carbon',
    effort: 'xhigh',
    answers,
  })
  const requests = requestsOf(written)
  assert.deepEqual(
    requests.map((request) => request.method),
    ['initialize', 'session/new', 'session/set_model', 'session/set_config_option'],
  )
  assert.equal(requests[2].params.modelId, 'gemini-4-carbon')
  assert.equal(requests[3].params.configId, 'thought_level')
  assert.equal(requests[3].params.value, 'high', 'unsupported xhigh is clamped to high')
  await session.stop()
})

test('an explicit variant model is sent as-is without contradicting effort', async (t) => {
  const answers = {
    'session/new': () => ({
      sessionId: 's1',
      models: { availableModels: [{ modelId: 'gemini-4-carbon-high' }] },
      configOptions: [{ id: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] }],
    }),
  }
  const { session, written } = await openSession(t, {
    model: 'gemini-4-carbon-high',
    effort: 'low',
    answers,
  })
  const requests = requestsOf(written)
  assert.deepEqual(requests.map((request) => request.method), ['initialize', 'session/new', 'session/set_model'])
  assert.equal(requests[2].params.modelId, 'gemini-4-carbon-high')
  await session.stop()
})

test('a recorded ACP conversation resumes with session/resume', async (t) => {
  const answers = {
    'session/resume': () => ({ sessionId: 'saved-7', models: { availableModels: [] } }),
  }
  const { session, written } = await openSession(t, {
    model: 'auto',
    effort: undefined,
    resumeSessionId: 'saved-7',
    answers,
  })
  const requests = requestsOf(written)
  assert.deepEqual(requests.map((request) => request.method), ['initialize', 'session/resume'])
  assert.equal(requests[1].params.sessionId, 'saved-7')
  assert.equal(requests[1].params.cwd, '/tmp')
  assert.equal(session.conversationId, 'saved-7')
  await session.stop()
})

test('cancel is a notification and unknown server requests get a method-not-found error', async (t) => {
  const { session, stdout, written } = await openSession(t)
  stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 777, method: 'workspace/unknownRequest', params: {} })}\n`,
  )
  await until(() => written.some((text) => text.includes('"id":777')))
  await session.interrupt()
  const messages = written
    .flatMap((text) => text.split('\n').filter(Boolean).map((line) => JSON.parse(line)))
  const unknownReply = messages.find((message) => message.id === 777)
  assert.equal(unknownReply.error.code, -32601)
  const cancel = messages.find((message) => message.method === 'session/cancel')
  assert.ok(cancel, 'session/cancel was written')
  assert.equal(cancel.id, undefined, 'session/cancel must be a notification, not a pending request')
  await session.stop()
})

test('exiting before the handshake rejects ready and fails pending requests', async () => {
  const { child, stdout, written } = fakeChild()
  const session = new AcpSession({
    child,
    stderrTail: () => 'boom tail',
    cwd: '/tmp',
    tools: TOOLS,
    model: 'auto',
  })
  await until(() => requestsOf(written).some((request) => request.method === 'initialize'))
  stdout.end()
  child.emit('exit', 1, null)
  await assert.rejects(session.ready, (error) => error.code === 'START_FAILED' && /exited before starting/.test(error.message))
  assert.equal(session.pendingRequests.size, 0, 'pending requests are rejected, not leaked')
})

test('a non-success stopReason throws before yielding a result', async (t) => {
  const { session, stdout, written } = await openSession(t)
  const collected = []
  let failure
  const draining = (async () => {
    try {
      for await (const event of session.read(undefined, undefined, TOOLS)) collected.push(event)
    } catch (error) {
      failure = error
    }
  })()
  session.begin([{ type: 'text', text: 'do something' }])
  await until(() => requestsOf(written).some((request) => request.method === 'session/prompt'))
  feedUpdate(stdout, 'agent_message_chunk', { content: { type: 'text', text: 'partial' }, messageId: 'm1' })
  const promptId = requestsOf(written).find((request) => request.method === 'session/prompt').id
  stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'refusal' } })}\n`,
  )
  await draining
  assert.match(failure?.message ?? '', /refused/)
  assert.equal(collected.some((event) => event.type === 'result'), false)
  assert.equal(session.outcome.kind, 'error')
  await session.stop()
})

test('prompt content preserves the ACP image block shape', async (t) => {
  const { session, written } = await openSession(t)
  session.begin([
    { type: 'text', text: 'look' },
    { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
  ])
  const prompt = written
    .flatMap((text) => text.split('\n').filter(Boolean).map((line) => JSON.parse(line)))
    .find((message) => message.method === 'session/prompt')
  assert.deepEqual(prompt.params.prompt[1], { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' })
  await session.stop()
})
