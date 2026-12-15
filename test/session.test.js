/** Unit tests for the session layer against a scripted fake child. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { AgySession, withDeadline, withTimeout } from '../lib/session.js'

/** A child-process stand-in: streams plus manual exit/error events. */
function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stdout.setEncoding('utf8')
  child.stderr = new PassThrough()
  child.stderr.setEncoding('utf8')
  child.written = []
  child.stdin = {
    write: (text, callback) => {
      child.written.push(text)
      callback?.(null)
    },
    end: () => {
      child.stdinEnded = true
      child.stdout.end()
    },
    on: () => child.stdin,
  }
  child.exitCode = null
  child.signalCode = null
  child.kill = (signal) => {
    child.killed = signal
    child.emit('exit', null, signal)
    return true
  }
  return child
}

function session(overrides = {}) {
  const child = fakeChild()
  const agy = new AgySession({
    child,
    stderrTail: () => 'fake stderr tail',
    conversationId: undefined,
    tools: 1,
    quiesceMs: 60,
    ...overrides,
  })
  return { agy, child }
}

const event = (child, payload) => child.stdout.write(`${JSON.stringify(payload)}\n`)

test('ready resolves with the first event and captures the conversation id', async () => {
  const { agy, child } = session()
  event(child, { type: 'init', conversation_id: 'conv-1' })
  const first = await agy.ready
  assert.equal(first.type, 'init')
  assert.equal(agy.conversationId, 'conv-1')
  assert.equal(agy.initialized, true)
})

test('ready rejects when the process dies before starting', async () => {
  const { agy, child } = session()
  child.stderr.write('error: auth required\n')
  child.emit('exit', 1, null)
  await assert.rejects(agy.ready, /exited before starting.*fake stderr tail/s)
})

test('begin writes the user event to stdin', () => {
  const { agy, child } = session()
  event(child, { type: 'init' })
  agy.begin([{ type: 'text', text: 'hello' }])
  const written = JSON.parse(child.written.at(-1))
  assert.equal(written.event, 'user')
  assert.equal(written.message.content[0].text, 'hello')
})

test('begin after the process ended throws', async () => {
  const { agy, child } = session()
  event(child, { type: 'init' })
  child.emit('exit', 0, null)
  assert.throws(() => agy.begin([]), /stopped/i)
})

test('read yields events, detects tool announcements and parks on quiescence', async () => {
  const { agy, child } = session()
  event(child, { type: 'init' })
  const iterator = agy.read(undefined, undefined, [{ name: 'bash' }])
  assert.equal((await iterator.next()).value.type, 'init')

  // Announce a harness tool; the stream then goes quiet like a parked dispatch.
  event(child, { type: 'step_update', step_type: 'tool', state: 'ACTIVE', tool_info: { name: 'mcp_dsh-harness_bash', parameters: {} } })
  const announced = await iterator.next()
  assert.equal(announced.value.tool_info.name, 'mcp_dsh-harness_bash')

  const quiesced = await iterator.next()
  assert.deepEqual(quiesced.value, { _quiesce: true })
  assert.deepEqual(agy.outcome, { kind: 'tools' })
  const done = await iterator.next()
  assert.equal(done.done, true)
})

test('read returns on the terminal result and reports each call usage', async () => {
  const { agy, child } = session()
  event(child, { type: 'init' })
  const iterator = agy.read(undefined, undefined, [])
  assert.equal((await iterator.next()).value.type, 'init')
  event(child, { type: 'result', conversation_id: 'conv-9', status: 'SUCCESS', usage: { input_tokens: 500, output_tokens: 40, cached_tokens: 100 } })
  const result = await iterator.next()
  assert.equal(result.value.type, 'result')
  assert.equal(result.done, false)
  assert.equal(agy.conversationId, 'conv-9')
  assert.equal(agy.outcome.kind, 'done', 'the outcome is recorded before the yield')
  assert.equal((await iterator.next()).done, true, 'the generator ends after the result')

  const snapshot = agy.usageSnapshot()
  assert.equal(snapshot.inputTokens, 500)
  assert.equal(snapshot.outputTokens, 40)
  assert.equal(snapshot.totalTokens, 640)
  assert.equal(snapshot.cacheReadTokens, 100)

  // stream-json reports conversation-cumulative totals. The next result is a
  // new call; its usage is the delta against the previous cumulative report,
  // not against zero and not a sum of both reports.
  agy.resetUsage()
  event(child, { type: 'result', status: 'SUCCESS', usage: { input_tokens: 1200, output_tokens: 90, cached_tokens: 100 } })
  await new Promise((resolve) => setTimeout(resolve, 10))
  const second = agy.usageSnapshot()
  assert.equal(second.inputTokens, 700)
  assert.equal(second.outputTokens, 50)
})

test('a failed result throws a classified error and ends the read', async () => {
  const { agy, child } = session()
  event(child, { type: 'init' })
  const iterator = agy.read(undefined, undefined, [])
  await iterator.next()
  event(child, { type: 'result', status: 'ERROR', response: 'Not signed in. Please run agy and sign in.' })
  await assert.rejects(iterator.next(), (error) => error.code === 'AUTH')
  assert.equal(agy.outcome.kind, 'error')
  const after = await iterator.next()
  assert.equal(after.done, true, 'the failed generator ends without yielding the result event')
})

test('a mid-read abort throws AbortError', async () => {
  const { agy } = session()
  // No events are pending, so the reader is genuinely waiting on the stream —
  // the state a parked tool round leaves it in when the harness cancels.
  const controller = new AbortController()
  const iterator = agy.read(controller.signal, undefined, [])
  const pending = iterator.next()
  controller.abort()
  await assert.rejects(pending, (error) => error.name === 'AbortError')
})

test('unparsable stdout lines are skipped', async () => {
  const { agy, child } = session()
  child.stdout.write('not json\n')
  event(child, { type: 'init' })
  const first = await agy.ready
  assert.equal(first.type, 'init')
})

test('stop closes stdin, escalates to SIGTERM and finishes', async () => {
  const { agy, child } = session()
  event(child, { type: 'init' })
  const stopping = agy.stop()
  // The fake exits when its stdin ends.
  setTimeout(() => child.emit('exit', 0, null), 10)
  await stopping
  assert.equal(child.stdinEnded, true)
  assert.equal(agy.ended, true)
  // A second stop is the same promise.
  assert.equal(await agy.stop(), await stopping)
})

test('buffered stdout is drained before exit finishes the session', async () => {
  const { agy, child } = session()
  const iterator = agy.read()
  event(child, { type: 'init' })
  assert.equal((await iterator.next()).value.type, 'init')
  const pending = iterator.next()
  child.stdout.end(JSON.stringify({ type: 'result', status: 'SUCCESS', response: 'ok' }))
  child.emit('exit', 0, null)
  const result = await pending
  assert.equal(result.value.type, 'result', 'the final buffered result is delivered before the exit becomes an error')
  assert.equal(result.value.response, 'ok')
})

test('withTimeout resolves on work or expiry, withDeadline rejects on expiry', async () => {
  assert.equal(await withTimeout(new Promise((resolve) => setTimeout(resolve, 5)), 1000), undefined)
  const slow = withTimeout(new Promise((resolve) => setTimeout(resolve, 500)), 10)
  assert.equal(await slow, undefined)
  await assert.rejects(withDeadline(new Promise(() => {}), 10, 'too slow'), /START_TIMEOUT|too slow/)
})
