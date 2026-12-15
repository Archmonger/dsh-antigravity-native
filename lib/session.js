/**
 * One live `agy` process, held open across the harness calls a tool round
 * needs.
 *
 * The two sides disagree about who blocks. The harness treats a tool round as
 * two model calls: `stream()` ends with `tool-calls`, the harness runs the
 * tools, and it calls `stream()` again with the results appended. Antigravity
 * treats the same round as one call that never ended: its MCP dispatch sits
 * blocked waiting for the tool result. The process is therefore parked at the
 * boundary, never closed, and resumed when the results arrive.
 *
 * Antigravity has no SDK and no pre-dispatch hook, so two mechanisms replace
 * the Claude ones:
 *
 * - **Quiescence**: the stream goes quiet while the child is blocked inside
 *   the MCP handler. After a harness tool announcement, silence for
 *   {@link QUIESCE_MS} means the batch of tool calls is complete; the read
 *   loop then yields a synthetic quiesce message and returns `tools`.
 * - **Cumulative usage**: the terminal `result` reports conversation-wide
 *   totals. Per-step usage is the delta against the previous report.
 *
 * @module dsh-antigravity-agent/session
 */

import { spawn } from 'node:child_process'
import { llmError, resultError } from './errors.js'
import { harnessNameOf } from './tools.js'

/** How long the stream must be silent, after a tool announcement, to park. */
export const QUIESCE_MS = 750

/** Resolve after `work` settles or the timeout elapses, whichever is first. */
export async function withTimeout(work, milliseconds) {
  let timer
  const expiry = new Promise((resolve) => {
    timer = setTimeout(resolve, milliseconds)
    timer.unref?.()
  })
  try {
    await Promise.race([Promise.resolve(work).catch(() => {}), expiry])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Like {@link withTimeout}, but a timeout rejects instead of resolving undefined. */
export async function withDeadline(work, milliseconds, message) {
  let timer
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => reject(llmError(message, 'START_TIMEOUT')), milliseconds)
    timer.unref?.()
  })
  try {
    return await Promise.race([work, expiry])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** The error a cancelled harness step produces. */
export function abortError() {
  if (typeof DOMException === 'function') return new DOMException('This operation was aborted', 'AbortError')
  const error = new Error('This operation was aborted')
  error.name = 'AbortError'
  return error
}

/** A session that has not started cannot be read; this is that failure. */
export function stoppedError() {
  return llmError('Antigravity session has stopped', 'SESSION_CLOSED')
}

/** Numbers that may arrive under either naming convention. */
function num(...values) {
  for (const value of values) if (Number.isFinite(value)) return value
  return 0
}

/**
 * agy 1.5.x wraps every stdout event in an envelope:
 * `{"event":"<kind>","<kind>":{...payload},"conversation_id":"..."}`. The rest
 * of this module speaks the flat internal shape `{type:"<kind>",...payload}`.
 * Flatten envelopes here so both shapes work; already-flat events (the offline
 * fake, older builds) pass through untouched.
 *
 * @param {any} event - a parsed stdout JSON object.
 * @returns {any} the flat internal event.
 */
export function normalizeEvent(event) {
  // Only the wire envelope carries the kind under an `event` key; flat events
  // (the offline fake's `{type:...}` shape) pass through untouched.
  const kind = typeof event.event === 'string' ? event.event : undefined
  if (kind === undefined) return event
  const payload = event[kind]
  const flat = {
    ...(typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload : {}),
    type: kind,
  }
  if (typeof flat.conversation_id !== 'string' && typeof event.conversation_id === 'string') {
    flat.conversation_id = event.conversation_id
  }
  return flat
}

/**
 * Start the `agy` process and wire its streams.
 *
 * @param {{executable: string, args: string[], env: Record<string, string>, cwd: string, onStderr?: (line: string) => void}} input
 * @returns {{child: import('node:child_process').ChildProcessWithoutNullStreams, stderrTail: () => string}}
 */
export function launchAgy({ executable, args, env, cwd, onStderr }) {
  const child = spawn(executable, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  let buffered = ''
  child.stderr.on('data', (chunk) => {
    buffered += chunk
    const lines = buffered.split('\n')
    buffered = lines.pop() ?? ''
    for (const line of lines) {
      stderr = `${stderr}${line}\n`
      if (stderr.length > 8192) stderr = stderr.slice(-8192)
      onStderr?.(line)
    }
  })
  child.stdin.on('error', () => {
    // A closed pipe during teardown is expected; exit handling reports it.
  })
  return { child, stderrTail: () => stderr.trim() }
}

export class AgySession {
  /**
   * @param {{child: import('node:child_process').ChildProcessWithoutNullStreams, stderrTail: () => string, conversationId?: string, tools: number, quiesceMs?: number, log?: any}} input
   */
  constructor({ child, stderrTail, conversationId, tools, quiesceMs = QUIESCE_MS, log }) {
    this.child = child
    this.stderrTail = stderrTail
    this.conversationId = conversationId
    this.toolCount = tools
    this.quiesceMs = quiesceMs
    this.log = log
    this.initialized = false
    this.ended = false
    this.stopping = undefined
    /** @type {{kind: 'tools'} | {kind: 'done', result: any} | {kind: 'error', error: Error} | undefined} */
    this.outcome = undefined
    /** Parsed events waiting for the reader. */
    this.events = []
    /** The single reader's wait slot; the adapter serializes readers with a mutex. */
    this.waiter = undefined
    /** Cumulative usage as the last `result` reported it. */
    this.cumulative = { input: 0, output: 0, read: 0, write: 0, reasoning: 0 }
    /** Per-step usage recorded as deltas. */
    this.usage = new Map()
    this.lastUsageId = undefined
    /** Diagnostics kept until the terminal result. */
    this.diagnostics = {}
    /** Resolves with the first event; rejects when the process dies before it. */
    this.readyResolvers = Promise.withResolvers()
    this.ready = this.readyResolvers.promise
    this.ready.catch(() => {})

    child.stdout.setEncoding('utf8')
    let buffer = ''
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line.length > 0) this.#accept(line)
        newline = buffer.indexOf('\n')
      }
    })
    child.stdout.on('end', () => {
      const rest = buffer.trim()
      if (rest.length > 0) this.#accept(rest)
      buffer = ''
    })
    child.on('error', (error) => {
      this.#finish()
      this.readyResolvers.reject(llmError(`Antigravity could not start: ${error.message}`, 'SPAWN_FAILED', { cause: error }))
    })
    child.on('exit', (code, signal) => {
      this.#finish()
      const tail = this.stderrTail()
      if (!this.initialized) {
        this.readyResolvers.reject(
          llmError(
            `Antigravity exited before starting (code ${String(code)}, signal ${String(signal)}).${tail.length > 0 ? ` ${tail}` : ''}`,
            'START_FAILED',
          ),
        )
      }
      if (this.waiter !== undefined) {
        const { resolve } = this.waiter
        this.waiter = undefined
        resolve(null)
      }
    })
  }

  /** Whether the process is still able to continue the conversation. */
  get running() {
    return !this.ended && this.stopping === undefined
  }

  #accept(line) {
    let event
    try {
      event = JSON.parse(line)
    } catch {
      this.log?.debug?.('antigravity-agent: unparsable stdout line: %s', line.slice(0, 200))
      return
    }
    if (event === null || typeof event !== 'object') return
    if (process.env.DSH_ANTIGRAVITY_TRACE === '1') {
      this.log?.debug?.('antigravity-agent: event %s', line.slice(0, 400))
    }
    event = normalizeEvent(event)
    if (!this.initialized) {
      this.initialized = true
      if (typeof event.conversation_id === 'string') this.conversationId = event.conversation_id
      this.readyResolvers.resolve(event)
    }
    if (event.type === 'result') {
      if (typeof event.conversation_id === 'string') this.conversationId = event.conversation_id
      this.#recordResultUsage(event.usage)
    }
    if (this.waiter !== undefined) {
      const { resolve } = this.waiter
      this.waiter = undefined
      resolve({ event })
    } else {
      this.events.push(event)
    }
  }

  #finish() {
    if (this.ended) return
    this.ended = true
    if (this.waiter !== undefined) {
      const { resolve } = this.waiter
      this.waiter = undefined
      resolve(null)
    }
  }

  /** Send the user input that starts a turn. */
  begin(content) {
    if (this.ended || this.stopping !== undefined) throw stoppedError()
    this.#write({ event: 'user', message: { content } })
  }

  #write(payload) {
    const text = `${JSON.stringify(payload)}\n`
    this.child.stdin.write(text, (error) => {
      if (error !== undefined && error !== null && !this.ended) {
        this.log?.debug?.('antigravity-agent: stdin write failed: %s', error.message)
      }
    })
  }

  /**
   * Take the next event, or report quiescence after `timeoutMs` of silence.
   * Returns null when the process ended. Rejects with an AbortError when the
   * harness cancels mid-wait, so a parked stream does not outlive the step.
   */
  async #take(timeoutMs, signal) {
    if (this.events.length > 0) return { event: this.events.shift() }
    if (this.ended) return null
    if (signal?.aborted === true) throw abortError()
    return new Promise((resolve, reject) => {
      let timer
      let onAbort
      const settle = (value, error) => {
        if (timer !== undefined) clearTimeout(timer)
        if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
        if (this.waiter?.resolve === settle) this.waiter = undefined
        if (error !== undefined) reject(error)
        else resolve(value)
      }
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => settle({ quiesce: true }), timeoutMs)
        timer.unref?.()
      }
      if (signal !== undefined) {
        onAbort = () => settle(undefined, abortError())
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.waiter = { resolve: settle }
    })
  }

  /**
   * Read until this harness step ends.
   *
   * A tool round RETURNS WITHOUT CLOSING the process: the MCP dispatches are
   * still parked and the next call resumes them. Any other ending closes the
   * turn.
   *
   * @param {AbortSignal | undefined} signal - harness cancellation.
   * @param {(message: any) => void} [onMessage] - observes every event before it is yielded.
   * @param {readonly {name: string}[]} [tools] - the harness tool surface.
   * @returns {AsyncGenerator<any, void, void>} parsed events.
   */
  async *read(signal, onMessage, tools = []) {
    let calledTools = false
    try {
      while (true) {
        if (signal?.aborted === true) throw abortError()
        const item = await this.#take(calledTools ? this.quiesceMs : undefined, signal)
        if (item === null) {
          this.ended = true
          throw stoppedError()
        }
        if (item.quiesce === true) {
          this.outcome = { kind: 'tools' }
          yield { _quiesce: true }
          return
        }
        const message = item.event
        // The outcome is recorded before the yield: a consumer that stops
        // reading right after the terminal event still sees where the turn ended.
        if (message.type === 'result') {
          const failure = resultError(message)
          this.outcome = failure === undefined ? { kind: 'done', result: message } : { kind: 'error', error: failure }
        }
        onMessage?.(message)
        yield message
        if (message.type === 'result') {
          if (this.outcome.kind === 'error') throw this.outcome.error
          return
        }
        if (message.type === 'step_update') {
          const info = message.tool_info
          if (
            info !== undefined &&
            typeof info?.name === 'string' &&
            info.output === undefined &&
            harnessNameOf(info.name, info.parameters, tools) !== undefined
          ) {
            calledTools = true
          }
        }
      }
    } catch (error) {
      if (this.outcome === undefined) this.outcome = { kind: 'error', error }
      throw error
    }
  }

  /** Interrupt the running turn, bounded so a wedged child cannot hang teardown. */
  async interrupt() {
    if (this.ended) return
    // Best effort: the stream protocol has no documented interrupt event, and
    // an unknown event is ignored. Teardown relies on stdin close and signals.
    try {
      this.#write({ event: 'interrupt' })
    } catch {
      // The pipe may already be gone.
    }
  }

  /** End the process and release its streams. Safe to call more than once. */
  async stop() {
    if (this.stopping !== undefined) return this.stopping
    this.stopping = (async () => {
      try {
        if (this.initialized && !this.ended) await withTimeout(this.interrupt(), 2000)
      } finally {
        try {
          this.child.stdin.end()
        } catch {
          // Already closed.
        }
        // A child that already exited (a stale `--conversation` id, say) fired
        // its exit event before this ran; waiting for it again would burn the
        // full deadline on a corpse.
        const exited = new Promise((resolve) => {
          if (this.child.exitCode !== null || this.child.signalCode !== null) resolve()
          else this.child.once('exit', resolve)
        })
        const deadline = new Promise((resolve) => setTimeout(resolve, 5000).unref?.())
        await Promise.race([exited, deadline])
        if (this.child.exitCode === null && this.child.signalCode === null) {
          this.child.kill('SIGTERM')
          await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000).unref?.())])
        }
        if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL')
        this.#finish()
      }
    })()
    return this.stopping
  }

  /**
   * Record one terminal result's usage.
   *
   * `result.usage` sums the WHOLE Antigravity conversation, so this step's
   * usage is the delta against the previous report; negatives clamp to zero.
   */
  #recordResultUsage(usage) {
    if (usage === undefined || usage === null) return
    const current = {
      input: num(usage.input_tokens, usage.inputTokens, usage.prompt_token_count),
      output: num(usage.output_tokens, usage.outputTokens, usage.candidates_token_count),
      read: num(usage.cache_read_tokens, usage.cached_tokens, usage.cached_content_token_count, usage.cache_read_input_tokens),
      write: num(usage.cache_creation_input_tokens),
      reasoning: num(usage.thoughts_token_count, usage.thinking_tokens, usage.reasoning_tokens),
    }
    const delta = {
      input: Math.max(0, current.input - this.cumulative.input),
      output: Math.max(0, current.output - this.cumulative.output),
      read: Math.max(0, current.read - this.cumulative.read),
      write: Math.max(0, current.write - this.cumulative.write),
      reasoning: Math.max(0, current.reasoning - this.cumulative.reasoning),
    }
    this.cumulative = current
    const id = `result-${this.cumulative.input}-${this.cumulative.output}`
    if (!this.usage.has(id)) {
      this.usage.set(id, delta)
      this.lastUsageId = id
    }
  }

  /** Snapshot usage in the harness's disjoint-counter shape. */
  usageSnapshot() {
    let output = 0
    let reasoning = 0
    for (const counts of this.usage.values()) {
      output += counts.output
      reasoning += counts.reasoning
    }
    const last = this.lastUsageId === undefined ? undefined : this.usage.get(this.lastUsageId)
    // DSH's turn panel computes the cache-hit percentage as
    // `cacheRead / (totalTokens - outputTokens)`. Omitting the total makes that
    // denominator NaN and the panel reports no/low hit even at 99%.
    const promptTokens = last === undefined ? undefined : last.input + last.read + last.write
    return {
      inputTokens: last?.input ?? 0,
      outputTokens: output,
      ...(promptTokens !== undefined
        ? {
            totalTokens: promptTokens + output,
            cacheReadTokens: last.read,
            cacheWriteTokens: last.write,
          }
        : {}),
      ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
    }
  }

  /** Forget usage so one harness step only reports its own calls. */
  resetUsage() {
    this.usage.clear()
    this.lastUsageId = undefined
  }
}
