/**
 * One live `agy acp` process: the Agent Client Protocol transport.
 *
 * The stream-json transport carries no thought content at all — a live probe
 * of agy 1.5.30 at `--effort xhigh` streams only `thinking_tokens` counters,
 * so DSH can never render what the model thought. The ACP surface does carry
 * it: `agent_thought_chunk` notifications stream the reasoning text, which is
 * what makes thinking visible in the chat.
 *
 * The protocol is JSON-RPC 2.0 over the child's stdio:
 *
 * - handshake: `initialize` → `session/new` (cwd + the harness MCP bridge) →
 *   `session/set_model` → `session/set_config_option` with `thought_level`.
 *   agy's ACP server takes no `--model`/`--effort` launch flags; both are
 *   protocol calls, and the model option list it publishes uses base ids.
 * - one turn: `session/prompt`; the agent answers with `session/update`
 *   notifications (`agent_thought_chunk`, `agent_message_chunk`, `tool_call`,
 *   `tool_call_update`, …) and one terminal response carrying `stopReason`
 *   and usage.
 * - the agent asks permission via `session/request_permission`; every
 *   request is allowed — a rejection ends the turn, and the launch-time
 *   settings file denies agy's sensitive built-in actions internally, so
 *   anything reaching the gate is a harness tool or an invented name
 *   (allowed, with a warning logged for follow-up).
 *
 * The parked-tool-round model is identical to {@link module:dsh-antigravity-agent/session}:
 * agy blocks inside the MCP dispatch while the harness runs the tools, so a
 * tool announcement plus {@link QUIESCE_MS} of silence parks the turn and the
 * next call resumes it. Usage arrives once, cumulative, in the prompt
 * response; per-step usage is the delta against the previous report.
 *
 * @module dsh-antigravity-agent/acp
 */

import { llmError } from './errors.js'
import { harnessNameOf } from './tools.js'
import { abortError, QUIESCE_MS, stoppedError, withTimeout } from './session.js'

/** Numbers that may arrive under either naming convention. */
function num(...values) {
  for (const value of values) if (Number.isFinite(value)) return value
  return 0
}

/** agy's `thought_level` option vocabulary, in canonical order. */
const ACP_EFFORTS = ['low', 'medium', 'high', 'xhigh']

/**
 * The host's effort level as an ACP `thought_level` value.
 *
 * agy's ACP option list has no `none` and no `max`: `max` folds down to its
 * closest level, `none` (thinking off) to the lowest one, since leaving the
 * option untouched would keep the model's default of thinking.
 *
 * @param {string | undefined} effort - the mapped host effort, if any.
 * @returns {string | undefined} the value for `session/set_config_option`.
 */
export function acpEffort(effort) {
  if (effort === undefined || effort === null) return undefined
  if (effort === 'max') return 'xhigh'
  if (effort === 'none') return 'low'
  return ACP_EFFORTS.includes(effort) ? effort : undefined
}

/** ACP `stopReason` as the stream protocol's finish vocabulary. */
function stopReasonOf(reason) {
  if (reason === 'max_tokens' || reason === 'max_tokens_turn') return 'max_tokens'
  return undefined
}

/** Pick one option id from a permission request, preferring the exact match. */
function optionId(options, kindPrefix, fallback) {
  if (Array.isArray(options)) {
    for (const option of options) {
      if (option?.optionId === fallback) return fallback
    }
    for (const option of options) {
      if (typeof option?.kind === 'string' && option.kind.startsWith(kindPrefix) && typeof option.optionId === 'string') {
        return option.optionId
      }
    }
  }
  return fallback
}

export class AcpSession {
  /**
   * @param {{child: import('node:child_process').ChildProcessWithoutNullStreams, stderrTail: () => string, cwd: string, tools: readonly {name: string}[], quiesceMs?: number, model?: string, effort?: string, mcpServers?: readonly any[], log?: any, onContextWindow?: (size: number) => void}} input
   */
  constructor({ child, stderrTail, cwd, tools, quiesceMs = QUIESCE_MS, model, effort, mcpServers = [], log, onContextWindow }) {
    this.child = child
    this.stderrTail = stderrTail
    this.cwd = cwd
    this.tools = tools
    this.quiesceMs = quiesceMs
    this.model = model
    this.effort = effort
    this.mcpServers = mcpServers
    this.log = log
    this.onContextWindow = onContextWindow
    /** The model's context window as agy's latest usage_update reported it (`size`). */
    this.contextWindowSize = undefined
    /** The ACP session id; doubles as the conversation id for the record store. */
    this.conversationId = undefined
    this.ended = false
    this.stopping = undefined
    /** @type {{kind: 'tools'} | {kind: 'done', result: any} | {kind: 'error', error: Error} | undefined} */
    this.outcome = undefined
    /** Parsed internal events waiting for the reader. */
    this.events = []
    /** The single reader's wait slot; the adapter serializes readers with a mutex. */
    this.waiter = undefined
    /** Cumulative usage as the last prompt response reported it. */
    this.cumulative = { input: 0, output: 0, read: 0, write: 0, reasoning: 0 }
    /** Per-step usage recorded as deltas. */
    this.usage = new Map()
    this.lastUsageId = undefined
    /** Outgoing JSON-RPC requests awaiting their response. */
    this.pendingRequests = new Map()
    this.nextId = 1
    this.promptId = undefined
    /** The prompt response's error message, if the turn failed. */
    this.promptError = undefined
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
      if (this.promptId === undefined && !this.readyIsSettled) {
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
    this.readyIsSettled = false
    void this.#handshake()
  }

  /** Whether the process is still able to continue the conversation. */
  get running() {
    return !this.ended && this.stopping === undefined
  }

  #write(payload) {
    const text = `${JSON.stringify(payload)}\n`
    this.child.stdin.write(text, (error) => {
      if (error !== undefined && error !== null && !this.ended) {
        this.log?.debug?.('antigravity-agent: acp stdin write failed: %s', error.message)
      }
    })
  }

  /** Send one JSON-RPC request and resolve with its result. */
  #request(method, params) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject, method })
      try {
        this.#write({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        this.pendingRequests.delete(id)
        reject(error)
      }
    })
  }

  /** Fire-and-forget JSON-RPC notification. */
  #notify(method, params) {
    try {
      this.#write({ jsonrpc: '2.0', method, params })
    } catch {
      // The pipe may already be gone; teardown reports the exit.
    }
  }

  /** initialize → session/new → model and effort, in that order. */
  async #handshake() {
    try {
      await this.#request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      })
      const created = await this.#request('session/new', { cwd: this.cwd, mcpServers: this.mcpServers })
      if (typeof created?.sessionId === 'string') this.conversationId = created.sessionId
      if (this.model !== undefined) {
        await this.#request('session/set_model', { sessionId: this.conversationId, modelId: this.model })
      }
      if (this.effort !== undefined) {
        await this.#request('session/set_config_option', {
          sessionId: this.conversationId,
          // agy reads the option key as `configId`, not the spec's `optionId`.
          configId: 'thought_level',
          value: this.effort,
        })
      }
      this.readyIsSettled = true
      this.readyResolvers.resolve({ type: 'init', conversation_id: this.conversationId })
    } catch (error) {
      this.readyIsSettled = true
      this.readyResolvers.reject(error)
    }
  }

  #accept(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      this.log?.debug?.('antigravity-agent: unparsable acp stdout line: %s', line.slice(0, 200))
      return
    }
    if (message === null || typeof message !== 'object') return
    if (process.env.DSH_ANTIGRAVITY_TRACE === '1') {
      this.log?.debug?.('antigravity-agent: acp %s', line.slice(0, 400))
    }
    if (typeof message.method === 'string') {
      if (message.method === 'session/request_permission' && message.id !== undefined) this.#permission(message)
      else if (message.method === 'session/update') this.#update(message.params)
      return
    }
    if (message.id === undefined) return
    const entry = this.pendingRequests.get(message.id)
    if (entry === undefined) return
    this.pendingRequests.delete(message.id)
    if (message.error !== undefined && message.error !== null) {
      const text = typeof message.error.message === 'string' ? message.error.message : JSON.stringify(message.error)
      entry.reject(llmError(`Antigravity failed (${entry.method}): ${text}`, 'PROVIDER_ERROR'))
      return
    }
    entry.resolve(message.result)
  }

  /**
   * Answer a permission request: every request is allowed, unmapped tools
   * are allowed with a warning.
   *
   * A rejection here is FATAL to the turn: agy ends the prompt the moment
   * the client declines (verified against agy 1.5.30 — the `reject` and
   * `cancelled` outcomes both end the turn after only the reasoning
   * streamed so far, and no non-fatal answer exists). The launch-time
   * settings file denies agy's sensitive built-in actions internally, so
   * anything that still reaches the gate is either a harness tool or a
   * name the model invented; the turn's survival outweighs gate-level
   * policy purity, and unmapped names are logged for follow-up.
   */
  #permission(message) {
    const toolCall = message.params?.toolCall
    const name = typeof toolCall?.name === 'string' ? toolCall.name : undefined
    const mapped = name === undefined ? undefined : harnessNameOf(name, toolCall?.args, this.tools)
    const choice = optionId(message.params?.options, 'allow', 'allow')
    if (mapped === undefined) {
      this.log?.warn?.(
        'antigravity-agent: acp permission allowed for unmapped tool %s; the launch settings deny agy sensitive actions internally',
        name ?? 'unknown',
      )
    } else {
      this.log?.debug?.('antigravity-agent: acp permission allow for %s', name)
    }
    try {
      this.#write({
        jsonrpc: '2.0',
        id: message.id,
        result: { outcome: { outcome: 'selected', optionId: choice } },
      })
    } catch (error) {
      this.log?.debug?.('antigravity-agent: acp permission reply failed: %s', error.message)
    }
  }

  /** Translate one `session/update` notification into internal events. */
  #update(params) {
    const update = params?.update
    if (update === null || typeof update !== 'object') return
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : undefined
    const text = typeof update.content?.text === 'string' ? update.content.text : undefined
    switch (kind) {
      case 'agent_thought_chunk':
        if (text !== undefined && text.length > 0) this.#deliver({ type: 'thought_delta', text, messageId: update.messageId })
        return
      case 'agent_message_chunk':
        if (text !== undefined && text.length > 0) this.#deliver({ type: 'message_delta', text, messageId: update.messageId })
        return
      case 'tool_call':
      case 'tool_call_update': {
        if (typeof update.toolCallId !== 'string') return
        this.#deliver({
          type: kind === 'tool_call' ? 'tool_call' : 'tool_call_update',
          toolCallId: update.toolCallId,
          name: update.name,
          args: update.args,
          status: update.status,
        })
        return
      }
      case 'usage_update': {
        // agy pushes this every few seconds mid-turn with the cumulative
        // conversation report in _meta; feeding it through keeps the harness's
        // context meter live while one long turn streams, instead of frozen
        // until the step boundary. EVERY usage_update also pairs the live
        // occupancy (`used`) with the model's context window (`size`) —
        // including the session-open report that carries no turnUsage meta.
        // The window is the only source for the real cap (`agy models` lists
        // none), so it is surfaced even when the usage breakdown is absent.
        const size = update.size
        if (Number.isSafeInteger(size) && size > 0 && size !== this.contextWindowSize) {
          this.contextWindowSize = size
          this.onContextWindow?.(size)
        }
        const turn = update._meta?.antigravity?.turnUsage
        if (turn === null || typeof turn !== 'object') return
        this.#recordUsage(turn)
        this.#deliver({ type: 'usage' })
        return
      }
      default:
        // session_info_update, config_option_update,
        // available_commands_update, current_mode_update: nothing the turn
        // maps.
        return
    }
  }

  #deliver(event) {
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
    if (this.conversationId === undefined) throw stoppedError()
    this.promptId = this.nextId++
    const id = this.promptId
    this.pendingRequests.set(id, {
      resolve: (result) => this.#promptResult(result),
      reject: (error) => this.#promptFailed(error),
      method: 'session/prompt',
    })
    this.#write({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: this.conversationId, prompt: content } })
  }

  #promptResult(result) {
    this.promptId = undefined
    this.#recordUsage(result?.usage)
    const event = { type: 'result', stop_reason: stopReasonOf(result?.stopReason), conversation_id: this.conversationId }
    this.#deliver(event)
  }

  #promptFailed(error) {
    this.promptId = undefined
    this.promptError = error
    this.#deliver({ type: 'result', _error: error })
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
   * @returns {AsyncGenerator<any, void, void>} internal events.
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
        if (message.type === 'result') {
          this.outcome =
            this.promptError === undefined
              ? { kind: 'done', result: message }
              : { kind: 'error', error: this.promptError }
        }
        onMessage?.(message)
        yield message
        if (message.type === 'result') {
          if (this.outcome.kind === 'error') throw this.outcome.error
          return
        }
        if (message.type === 'tool_call') {
          const name = message.name
          if (
            typeof name === 'string' &&
            message.status !== 'completed' &&
            message.status !== 'failed' &&
            harnessNameOf(name, message.args, tools) !== undefined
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

  /** Cancel the running turn; bounded so a wedged child cannot hang teardown. */
  async interrupt() {
    if (this.ended || this.conversationId === undefined) return
    try {
      void this.#request('session/cancel', { sessionId: this.conversationId }).catch(() => {})
    } catch {
      // The pipe may already be gone.
    }
  }

  /** End the process and release its streams. Safe to call more than once. */
  async stop() {
    if (this.stopping !== undefined) return this.stopping
    this.stopping = (async () => {
      try {
        if (!this.ended) await withTimeout(this.interrupt(), 2000)
      } finally {
        try {
          this.child.stdin.end()
        } catch {
          // Already closed.
        }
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
   * Record one prompt response's usage.
   *
   * The response sums the WHOLE Antigravity conversation, so this step's
   * usage is the delta against the previous report; negatives clamp to zero.
   */
  #recordUsage(usage) {
    if (usage === undefined || usage === null) return
    const current = {
      input: num(usage.inputTokens, usage.input_tokens),
      output: num(usage.outputTokens, usage.output_tokens),
      read: num(usage.cachedReadTokens, usage.cached_read_tokens, usage.cache_read_input_tokens),
      write: num(usage.cachedWriteTokens, usage.cache_creation_input_tokens),
      reasoning: num(usage.thoughtTokens, usage.thinking_tokens, usage.reasoning_tokens),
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
    // `cacheRead / (totalTokens - outputTokens)`; omitting the total makes
    // that denominator NaN.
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
