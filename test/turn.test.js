/** Unit tests for the event-to-chunk translator. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Turn } from '../lib/turn.js'
import { PendingTools } from '../lib/tools.js'

const TOOLS = [{ name: 'bash' }, { name: 'read_file' }]

function harness(sessionOverrides = {}) {
  const session = {
    usageSnapshot: () => ({ inputTokens: 0, outputTokens: 0 }),
    ...sessionOverrides,
  }
  const pending = new PendingTools()
  const turn = new Turn({ tools: TOOLS, pending, session })
  return { turn, pending, session }
}

test('a mid-turn usage event republishes the snapshot as a live meter chunk', () => {
  const snapshot = { inputTokens: 12437, outputTokens: 587, totalTokens: 20592, cacheReadTokens: 7568 }
  const { turn } = harness({ usageSnapshot: () => snapshot })
  assert.deepEqual(turn.push({ type: 'usage' }), [{ type: 'usage', usage: snapshot }])
  turn.push({ type: 'message_delta', text: 'Hello', messageId: 'm1' })
  turn.push({ type: 'result', stop_reason: 'end_turn' })
  assert.deepEqual(turn.push({ type: 'usage' }), [], 'usage stops streaming once the turn is finished')
})

test('text deltas stream as blocks and close on step DONE', () => {
  const { turn } = harness()
  const chunks = []
  chunks.push(...turn.push({ type: 'step_update', step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Hello ' }))
  chunks.push(...turn.push({ type: 'step_update', step_type: 'agent_response', state: 'ACTIVE', text_delta: 'world' }))
  chunks.push(...turn.push({ type: 'step_update', step_type: 'agent_response', state: 'DONE' }))
  assert.deepEqual(chunks.map((chunk) => chunk.type), ['block-start', 'text-delta', 'text-delta', 'block-end'])
  assert.equal(chunks[0].blockType, 'text')
  assert.equal(chunks.at(-1).block.text, 'Hello world')
  assert.equal(turn.replyBlocks.length, 1)
})

test('stream-json standalone agy warnings fail the turn with the classified code', () => {
  const session = { usageSnapshot: () => ({ inputTokens: 0, outputTokens: 0 }) }
  const turn = new Turn({
    tools: TOOLS,
    pending: new PendingTools(),
    session,
    filterNotices: true,
  })
  assert.deepEqual(
    turn.push({
      type: 'step_update',
      step_type: 'agent_response',
      state: 'ACTIVE',
      text_delta: '\n⚠ Individual ',
    }),
    [],
    'a candidate notice is held until the standalone message is complete',
  )
  turn.push({
    type: 'step_update',
    step_type: 'agent_response',
    state: 'ACTIVE',
    text_delta: 'quota reached. Please upgrade your subscription.',
  })
  assert.throws(
    () => turn.push({ type: 'step_update', step_type: 'agent_response', state: 'DONE' }),
    (error) => error.code === 'QUOTA',
  )
  assert.equal(turn.replyBlocks.length, 0, 'the warning is not recorded as model output')
})

test('stream-json normal text is released unchanged by the notice filter', () => {
  const session = { usageSnapshot: () => ({ inputTokens: 0, outputTokens: 0 }) }
  const turn = new Turn({
    tools: TOOLS,
    pending: new PendingTools(),
    session,
    filterNotices: true,
  })
  const chunks = []
  chunks.push(
    ...turn.push({
      type: 'step_update',
      step_type: 'agent_response',
      state: 'ACTIVE',
      text_delta: 'Hello ',
    }),
  )
  chunks.push(
    ...turn.push({
      type: 'step_update',
      step_type: 'agent_response',
      state: 'ACTIVE',
      text_delta: 'world',
    }),
  )
  chunks.push(...turn.push({ type: 'step_update', step_type: 'agent_response', state: 'DONE' }))
  const deltas = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text)
  assert.deepEqual(deltas, ['Hello ', 'world'])
  assert.equal(chunks.at(-1).block.text, 'Hello world')
})

test('a resent full block is treated as cumulative, not duplicated', () => {
  const { turn } = harness()
  const chunks = []
  chunks.push(...turn.push({ type: 'step_update', step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Hello' }))
  chunks.push(...turn.push({ type: 'step_update', step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Hello world' }))
  chunks.push(...turn.push({ type: 'step_update', step_type: 'agent_response', state: 'DONE' }))
  const deltas = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text)
  assert.deepEqual(deltas, ['Hello', ' world'])
  assert.equal(chunks.at(-1).block.text, 'Hello world')
})

test('an exact duplicate text resend emits no extra delta', () => {
  const { turn } = harness()
  const chunks = []
  chunks.push(...turn.push({ type: 'message_delta', text: 'Hello', messageId: 'm1' }))
  chunks.push(...turn.push({ type: 'message_delta', text: 'Hello', messageId: 'm1' }))
  chunks.push(...turn.push({ type: 'step_update', step_type: 'agent_response', state: 'DONE' }))
  assert.deepEqual(
    chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text),
    ['Hello'],
  )
  assert.equal(chunks.at(-1).block.text, 'Hello')
})

test('each active tool announcement is a call; completion echoes are ignored', () => {
  const { turn } = harness()
  const info = { name: 'mcp_dsh-harness_bash', parameters: { command: 'ls' } }
  const active = () =>
    turn.push({ type: 'step_update', step_type: 'tool', state: 'ACTIVE', tool_info: info })
  assert.equal(active().filter((chunk) => chunk.type === 'block-end').length, 1)
  assert.equal(
    active().filter((chunk) => chunk.type === 'block-end').length,
    1,
    'a second announcement is a second call even with the same name and arguments',
  )
  const completion = turn.push({
    type: 'step_update',
    step_type: 'tool',
    state: 'DONE',
    tool_info: { ...info, output: { content: [] } },
  })
  assert.equal(completion.length, 0, 'a completion echo is not announced as another call')
  assert.equal(active().filter((chunk) => chunk.type === 'block-end').length, 1, 'a new call after completion announces')
})

test('an eager tool announcement emits a tool-call chunk and expects the call', () => {
  const { turn, pending } = harness()
  const chunks = turn.push({
    type: 'step_update',
    step_type: 'tool',
    state: 'ACTIVE',
    tool_info: { name: 'mcp_dsh-harness_bash', parameters: { command: 'ls' } },
  })
  const call = chunks.find((chunk) => chunk.type === 'block-end').block
  assert.equal(call.type, 'tool-call')
  assert.equal(call.name, 'bash')
  assert.equal(JSON.parse(call.arguments).command, 'ls')
  assert.equal(turn.calledTools, true)
  assert.equal(pending.busy, true, 'the announcement must park a waiting call')
})

test('parallel same-name announcements keep their arguments for out-of-order dispatch', async () => {
  const { turn, pending } = harness()
  turn.push({
    type: 'step_update',
    step_type: 'tool',
    state: 'ACTIVE',
    tool_info: { name: 'mcp_dsh-harness_1234abcd_read_file', parameters: { path: '/a' } },
  })
  turn.push({
    type: 'step_update',
    step_type: 'tool',
    state: 'ACTIVE',
    tool_info: { name: 'mcp_dsh-harness_1234abcd_read_file', parameters: { path: '/b' } },
  })
  const ids = [...pending.byId.keys()]
  const callB = pending.call('read_file', { path: '/b' })
  const callA = pending.call('read_file', { path: '/a' })
  pending.resolve(ids[0], { content: [{ type: 'text', text: 'A' }] })
  pending.resolve(ids[1], { content: [{ type: 'text', text: 'B' }] })
  assert.equal((await callA).content[0].text, 'A')
  assert.equal((await callB).content[0].text, 'B')
})

test('agy UI metadata is stripped before emitting and before matching the MCP request', async () => {
  const { turn, pending } = harness()
  const chunks = turn.push({
    type: 'step_update',
    step_type: 'tool',
    state: 'ACTIVE',
    tool_info: {
      name: 'mcp_dsh-harness_read_file',
      parameters: { path: '/a', toolSummary: 'Read a' },
    },
  })
  const call = chunks.find((chunk) => chunk.type === 'block-end').block
  assert.deepEqual(JSON.parse(call.arguments), { path: '/a' })
  const dispatched = pending.call('read_file', { path: '/a' })
  pending.resolve(call.id, { content: [{ type: 'text', text: 'A' }] })
  assert.deepEqual(await dispatched, { content: [{ type: 'text', text: 'A' }] })
})

test('a lazy dispatcher announcement parses the real tool name', () => {
  const { turn } = harness()
  const chunks = turn.push({
    type: 'step_update',
    step_type: 'tool',
    state: 'ACTIVE',
    tool_info: { name: 'call_mcp_tool', parameters: { serverName: 'dsh-harness', toolName: 'read_file', arguments: { path: '/tmp/x' } } },
  })
  const call = chunks.find((chunk) => chunk.type === 'block-end').block
  assert.equal(call.name, 'read_file')
})

test('built-in and unknown tools are skipped', () => {
  const { turn } = harness()
  const chunks = turn.push({ type: 'step_update', step_type: 'tool', state: 'ACTIVE', tool_info: { name: 'read_url', parameters: {} } })
  assert.equal(chunks.length, 0)
  assert.equal(turn.calledTools, false)
})

test('completion echoes do not re-announce', () => {
  const { turn } = harness()
  turn.push({ type: 'step_update', step_type: 'tool', state: 'ACTIVE', tool_info: { name: 'mcp_dsh-harness_bash', parameters: {} } })
  const echo = turn.push({ type: 'step_update', step_type: 'tool', state: 'DONE', tool_info: { name: 'mcp_dsh-harness_bash', output: { content: [] } } })
  assert.equal(echo.filter((chunk) => chunk.type === 'block-end').length, 0)
  assert.equal(turn.replyBlocks.filter((block) => block.type === 'tool-call').length, 1)
})

test('quiescence finishes the step with tool-calls and a usage chunk', () => {
  const { turn } = harness({ usageSnapshot: () => ({ inputTokens: 10, outputTokens: 5 }) })
  turn.push({ type: 'step_update', step_type: 'tool', state: 'ACTIVE', tool_info: { name: 'mcp_dsh-harness_bash', parameters: {} } })
  const chunks = turn.push({ _quiesce: true })
  assert.deepEqual(chunks.map((chunk) => chunk.type), ['usage', 'finish'])
  assert.deepEqual(chunks[1].reason, { kind: 'tool-calls' })
  // A second quiesce is inert.
  assert.equal(turn.push({ _quiesce: true }).length, 0)
})

test('quiescence without a tool announcement is inert', () => {
  const { turn } = harness()
  turn.push({ type: 'step_update', step_type: 'agent_response', state: 'ACTIVE', text_delta: 'hi' })
  assert.equal(turn.push({ _quiesce: true }).length, 0)
})

test('a result finishes with stop and publishes usage', () => {
  const { turn } = harness({ usageSnapshot: () => ({ inputTokens: 100, outputTokens: 20 }) })
  turn.push({ type: 'message_delta', text: 'Hello', messageId: 'm1' })
  const chunks = turn.push({ type: 'result', status: 'SUCCESS', usage: {} })
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.ok(finish, 'the turn finishes')
  assert.deepEqual(finish.reason, { kind: 'stop' })
  assert.ok(chunks.some((chunk) => chunk.type === 'usage'), 'the usage snapshot is published')
  assert.equal(turn.push({ type: 'result', status: 'SUCCESS' }).length, 0, 'a second result is inert')
})

test('max_tokens finish reason is surfaced', () => {
  const { turn } = harness({ usageSnapshot: () => ({ inputTokens: 1, outputTokens: 1 }) })
  const chunks = turn.push({ type: 'result', status: 'SUCCESS', stop_reason: 'max_tokens' })
  assert.deepEqual(chunks.at(-1).reason, { kind: 'max-tokens' })
})

test('empty usage publishes no usage chunk', () => {
  const { turn } = harness({ usageSnapshot: () => ({ inputTokens: 0, outputTokens: 0 }) })
  turn.push({ type: 'message_delta', text: 'Hello', messageId: 'm1' })
  const chunks = turn.push({ type: 'result', status: 'SUCCESS' })
  assert.deepEqual(chunks.filter((chunk) => chunk.type === 'usage'), [])
  assert.ok(chunks.some((chunk) => chunk.type === 'finish'))
})

test('a result with no reply content ends the turn as an error', () => {
  const { turn } = harness()
  turn.push({ type: 'thought_delta', text: 'Let me think about this.', messageId: 'm1' })
  assert.throws(
    () => turn.push({ type: 'result', stop_reason: 'end_turn' }),
    /ended the turn without any reply content/,
    'a turn that streamed reasoning but no text or tool call is an internal stop, not an empty success',
  )
})

test('a failed prompt result throws before any finish chunk', () => {
  const { turn } = harness()
  assert.throws(() => turn.push({ type: 'result', _error: new Error('prompt failed') }), /prompt failed/)
  assert.equal(turn.finished, false, 'a failed turn is not marked finished')
})

test('init verifies the harness MCP server connected', () => {
  const { turn } = harness()
  turn.push({ type: 'init', mcp_servers: [{ name: 'dsh-harness', status: 'connected' }] })
  assert.throws(
    () => harness().turn.push({ type: 'init', mcp_servers: [{ name: 'dsh-harness', status: 'failed' }] }),
    /did not connect/,
  )
  // Builds that do not report servers are accepted; the live spike verifies.
  harness().turn.push({ type: 'init' })
})

test('unknown events produce no chunks', () => {
  const { turn } = harness()
  assert.equal(turn.push({ type: 'step_update', step_type: 'user_input', state: 'DONE' }).length, 0)
  assert.equal(turn.push({ type: 'something_new' }).length, 0)
})

test('a step type change closes an open text block', () => {
  const { turn } = harness()
  const chunks = []
  chunks.push(...turn.push({ type: 'step_update', step_type: 'agent_response', state: 'ACTIVE', text_delta: 'thinking out loud' }))
  chunks.push(...turn.push({ type: 'step_update', step_type: 'tool', state: 'ACTIVE', tool_info: { name: 'mcp_dsh-harness_bash', parameters: {} } }))
  // The tool announcement closes the text block and opens a tool-call block of
  // its own; only the text close is under test here.
  const closed = chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'text')
  assert.equal(closed.length, 1)
  assert.equal(closed[0].block.text, 'thinking out loud')
})
