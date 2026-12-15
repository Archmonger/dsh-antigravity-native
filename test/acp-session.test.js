/** Unit tests for the ACP transport: handshake, event mapping, permission
 * policy, the parked-tool boundary and cumulative usage. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { AcpSession, acpEffort } from '../lib/acp.js'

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
    model: 'gemini-4-neon',
    effort: 'xhigh',
    mcpServers: [{ name: 'dsh-harness', command: 'node', args: ['bridge.mjs'] }],
    log: undefined,
    ...overrides,
  })
  const stop = responder(written, stdout, { 'session/new': () => ({ sessionId: 's1' }) }, overrides.withhold ?? ['session/prompt'])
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

test('the gate allows everything: a rejection would end the turn', async (t) => {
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
  const outcomes = Object.fromEntries(updatesOf(written).map((message) => [message.id, message.result.outcome.optionId]))
  assert.equal(outcomes[90], 'allow', 'a mapped harness tool may run')
  assert.equal(
    outcomes[91],
    'allow',
    'a reject or cancelled answer ends the turn after the reasoning streamed so far; ' +
      'the launch-time settings deny agy sensitive actions internally instead',
  )
  assert.equal(warnings.length, 1, 'the unmapped built-in is logged for follow-up')
  assert.match(warnings[0], /unmapped tool run_command/)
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

test('per-step usage is the delta against the cumulative report', async (t) => {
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
  assert.equal(usage.inputTokens, 150, 'the delta against the first cumulative report')
  assert.equal(usage.outputTokens, 20)
  assert.equal(usage.totalTokens, 170)
  await session.stop()
})
