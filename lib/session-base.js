/**
 * Shared lifecycle for a live `agy` child process.
 *
 * The two wire transports differ in framing and turn protocol, but both own
 * one long-lived child process, keep a single read loop parked across tool
 * rounds, account for cumulative usage, and need the same exit/teardown
 * guarantees. This base class owns those mechanics; subclasses supply the
 * transport-specific parsing, result handling, tool-announcement detection
 * and usage field names.
 *
 * @module dsh-antigravity-native/session-base
 */

import { llmError } from './errors.js'
import { withResolvers } from './util.js'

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
export function num(...values) {
  for (const value of values) if (Number.isFinite(value)) return value
  return 0
}

export class SessionBase {
  /**
   * @param {{child: import('node:child_process').ChildProcessWithoutNullStreams, stderrTail: () => string, tools?: readonly {name: string}[], quiesceMs?: number, log?: any, traceLabel?: string, unparsableLabel?: string, writeErrorLabel?: string}} input
   */
  constructor({
    child,
    stderrTail,
    tools = [],
    quiesceMs = QUIESCE_MS,
    log,
    traceLabel = 'event',
    unparsableLabel = 'stdout',
    writeErrorLabel = 'antigravity-native: stdin write failed',
  }) {
    this.child = child
    this.stderrTail = stderrTail
    this.tools = tools
    this.quiesceMs = quiesceMs
    this.log = log
    this.traceLabel = traceLabel
    this.unparsableLabel = unparsableLabel
    this.writeErrorLabel = writeErrorLabel
    this.ended = false
    this.exited = false
    this.stopping = undefined
    /** @type {{kind: 'tools'} | {kind: 'done', result: any} | {kind: 'error', error: Error} | undefined} */
    this.outcome = undefined
    /** Parsed events waiting for the reader. */
    this.events = []
    /** The single reader's wait slot; the adapter serializes readers with a mutex. */
    this.waiter = undefined
    /** Raw cumulative counters as the last usage report reported them. */
    this.cumulative = { input: 0, output: 0, read: 0, write: 0, reasoning: 0 }
    /**
     * Usage of the latest LLM call the transport reported. A report carries
     * cumulative counters; the difference between two reports is the current
     * call's disjoint usage. DSH wants that call's usage (the last sample wins
     * in its meter), never the sum of calls inside one prompt.
     */
    this.latestUsage = undefined
    /** Usage of the most recent call; kept across steps (see `lastCallContext`). */
    this.lastCallUsage = undefined
    /** Resolves with the transport's init event; rejects when the process dies first. */
    this.readyIsSettled = false
    this.readyResolvers = withResolvers()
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
      const failure = llmError(`Antigravity could not start: ${error.message}`, 'SPAWN_FAILED', { cause: error })
      this._onSpawnError?.(failure)
      this.#finish()
      this._failReady(failure)
    })
    child.on('exit', (code, signal) => {
      this.exited = true
      // 'exit' can fire before the pipe delivers its final buffered stdout
      // chunks. Let stdout end/close first (with a short safety bound) so a
      // final result is never dropped in favor of a generic stop.
      const finalize = () => {
        const tail = this.stderrTail()
        const error = llmError(
          `Antigravity exited (code ${String(code)}, signal ${String(signal)}).${tail.length > 0 ? ` ${tail}` : ''}`,
          'SESSION_CLOSED',
        )
        this._onExitError?.(error)
        this.#finish()
        if (!this.readyIsSettled) {
          this._failReady(
            llmError(
              `Antigravity exited before starting (code ${String(code)}, signal ${String(signal)}).${tail.length > 0 ? ` ${tail}` : ''}`,
              'START_FAILED',
            ),
          )
        }
      }
      if (child.stdout.readableEnded || child.stdout.destroyed) {
        finalize()
        return
      }
      let done = false
      const once = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        child.stdout.removeListener('end', once)
        child.stdout.removeListener('close', once)
        finalize()
      }
      const timer = setTimeout(once, 150)
      timer.unref?.()
      child.stdout.once('end', once)
      child.stdout.once('close', once)
    })
  }

  #accept(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      this.log?.debug?.('antigravity-native: unparsable %s line: %s', this.unparsableLabel, line.slice(0, 200))
      return
    }
    if (message === null || typeof message !== 'object') return
    if (process.env.DSH_ANTIGRAVITY_TRACE === '1') {
      this.log?.debug?.('antigravity-native: %s %s', this.traceLabel, line.slice(0, 400))
    }
    this._handleMessage(message)
  }

  /**
   * Resolve the initiation promise. Idempotent so a late transport error cannot
   * reverse an already-completed start.
   */
  _markReady(value) {
    if (this.readyIsSettled) return
    this.readyIsSettled = true
    this.readyResolvers.resolve(value)
  }

  _failReady(error) {
    if (this.readyIsSettled) return
    this.readyIsSettled = true
    this.readyResolvers.reject(error)
  }

  /** Hand one parsed wire message to the transport. */
  _handleMessage(_message) {
    throw new Error('SessionBase subclass must implement _handleMessage')
  }

  /** Whether a message is a real harness tool announcement (not a completion echo). */
  _announcesTool(_message, _tools) {
    return false
  }

  /**
   * Handle a terminal result event: classify it, record the outcome, and either
   * emit it (success) or throw (failure). Returns the event to yield.
   */
  _consumeResult(_message, _onMessage) {
    throw new Error('SessionBase subclass must implement _consumeResult')
  }

  /** Normalize one usage report from the transport's field names. */
  _parseUsage(_usage) {
    throw new Error('SessionBase subclass must implement _parseUsage')
  }

  /** Waiters are resolved when a message arrives or the process ends. */
  _deliver(event) {
    if (this.waiter !== undefined) {
      const { resolve } = this.waiter
      this.waiter = undefined
      resolve({ event })
    } else {
      this.events.push(event)
    }
  }

  _write(payload) {
    const text = `${JSON.stringify(payload)}\n`
    this.child.stdin.write(text, (error) => {
      if (error !== undefined && error !== null && !this.ended) {
        this.log?.debug?.('%s: %s', this.writeErrorLabel, error.message)
      }
    })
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
      const arm = (milliseconds) => {
        if (timer !== undefined) clearTimeout(timer)
        timer = setTimeout(() => settle({ quiesce: true }), milliseconds)
        timer.unref?.()
      }
      if (timeoutMs !== undefined) arm(timeoutMs)
      if (signal !== undefined) {
        onAbort = () => settle(undefined, abortError())
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.waiter = { resolve: settle, arm }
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
   * @returns {AsyncGenerator<any, void, void>} transport events.
   */
  async *read(signal, onMessage, tools = []) {
    let calledTools = false
    try {
      while (true) {
        if (signal?.aborted === true) throw abortError()
        // Arm the quiesce window as soon as a harness tool is announced. This
        // deliberately does not wait for the MCP dispatch: an early park is
        // safe (PendingTools decouples dispatch from announcement), while a
        // dispatch that lands between two read() calls must never leave the
        // loop with no timer at all.
        const timeout = calledTools ? this.quiesceMs : undefined
        const item = await this.#take(timeout, signal)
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
          // A failed turn must never surface as a normal result/finish.
          const result = this._consumeResult(message, onMessage)
          yield result
          return
        }
        onMessage?.(message)
        yield message
        if (this._announcesTool(message, tools)) {
          calledTools = true
        }
      }
    } catch (error) {
      if (this.outcome === undefined) this.outcome = { kind: 'error', error }
      throw error
    }
  }

  /**
   * Interrupt the running turn. Transports override; the base teardown bounds
   * it so a wedged child cannot hang `stop()`.
   */
  async interrupt() {}

  /** Whether `stop()` should ask the transport to interrupt before closing stdin. */
  _shouldInterrupt() {
    return !this.ended
  }

  /** End the process and release its streams. Safe to call more than once. */
  async stop() {
    if (this.stopping !== undefined) return this.stopping
    this.stopping = (async () => {
      try {
        if (this._shouldInterrupt()) await withTimeout(this.interrupt(), 2000)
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
   * Record one cumulative usage report.
   *
   * Transports report running totals (stream-json across the conversation,
   * ACP across all internal calls of one `session/prompt`). The delta against
   * the previous report is the current call's usage. A delta that adds only
   * output extends the current call; one that adds prompt counters starts a
   * new call. A counter regression means the transport reset its running
   * totals, so the report itself becomes the new baseline.
   */
  _recordUsage(usage) {
    if (usage === undefined || usage === null) return
    const current = this._parseUsage(usage)
    const previous = this.cumulative
    const regressed =
      current.input < previous.input ||
      current.output < previous.output ||
      current.read < previous.read ||
      current.write < previous.write ||
      current.reasoning < previous.reasoning
    const base = regressed ? { input: 0, output: 0, read: 0, write: 0, reasoning: 0 } : previous
    const delta = {
      input: Math.max(0, current.input - base.input),
      output: Math.max(0, current.output - base.output),
      read: Math.max(0, current.read - base.read),
      write: Math.max(0, current.write - base.write),
      reasoning: Math.max(0, current.reasoning - base.reasoning),
    }
    this.cumulative = current
    const newCall = regressed || delta.input > 0 || delta.read > 0 || delta.write > 0
    if (newCall) {
      if (delta.input > 0 || delta.read > 0 || delta.write > 0 || delta.output > 0 || delta.reasoning > 0) {
        this.latestUsage = delta
        this.lastCallUsage = delta
      }
      return
    }
    // A same-call report that only adds generated tokens (the terminal result
    // after the last mid-turn update) must not drop the prompt counters.
    if (this.latestUsage !== undefined && (delta.output > 0 || delta.reasoning > 0)) {
      this.latestUsage = {
        ...this.latestUsage,
        output: this.latestUsage.output + delta.output,
        reasoning: this.latestUsage.reasoning + delta.reasoning,
      }
      this.lastCallUsage = this.latestUsage
    }
  }

  /**
   * Context occupancy after the most recent model call of this process:
   * its prompt (input plus cache traffic) and the tokens it generated, which
   * join the history the next call reads. Unlike `latestUsage` this survives
   * `resetUsage()`, so a step that made no model call can still report where
   * the context stands. Undefined until a call has reported usage.
   *
   * @returns {{promptTokens: number, outputTokens: number} | undefined}
   */
  lastCallContext() {
    const counts = this.lastCallUsage
    if (counts === undefined) return undefined
    return { promptTokens: counts.input + counts.read + counts.write, outputTokens: counts.output }
  }

  /** Whether a model call reported usage since the last `resetUsage()`. */
  hasStepUsage() {
    return this.latestUsage !== undefined
  }

  /** Snapshot usage in the harness's disjoint-counter shape. */
  usageSnapshot() {
    if (this.latestUsage === undefined) return { inputTokens: 0, outputTokens: 0 }
    const counts = this.latestUsage
    const { input, output, read, write, reasoning } = counts
    const snapshot = {
      inputTokens: input,
      outputTokens: output,
      ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
    }
    // DSH's turn panel computes the cache-hit percentage as
    // `cacheRead / (totalTokens - outputTokens)`; all counters are disjoint.
    snapshot.totalTokens = input + read + write + output
    snapshot.cacheReadTokens = read
    snapshot.cacheWriteTokens = write
    return snapshot
  }

  /** Forget the step's last usage sample so the next call starts clean. */
  resetUsage() {
    this.latestUsage = undefined
  }

  /**
   * Drop the cumulative baseline when the transport restarts its running
   * counters (ACP does this for every new `session/prompt`).
   */
  _resetCumulativeUsage() {
    this.cumulative = { input: 0, output: 0, read: 0, write: 0, reasoning: 0 }
    this.latestUsage = undefined
  }
}
