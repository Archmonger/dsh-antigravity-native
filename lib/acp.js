/**
 * One live `agy acp` process: the Agent Client Protocol transport.
 *
 * The protocol is JSON-RPC 2.0 over the child's stdio:
 *
 * - handshake: `initialize` → `session/new` (or `session/resume` for a
 *   recorded conversation) with cwd and the harness MCP bridge. The session
 *   response publishes available model variants, config options and modes.
 *   Model and effort are applied with `session/set_model` and, when the model
 *   needs it, `session/set_config_option` with `thought_level`.
 * - one turn: `session/prompt`; the agent answers with `session/update`
 *   notifications (`agent_thought_chunk`, `agent_message_chunk`, `tool_call`,
 *   `tool_call_update`, usage_update, …) and one terminal response carrying
 *   `stopReason`. Some failures are JSON-RPC errors instead of responses.
 * - the agent asks permission via `session/request_permission`. The gate
 *   always selects an allow option: a rejection or error here ends the turn
 *   immediately after reasoning has streamed, with no reply. Policy lives in
 *   the launch-time settings file, where agy turns a deny into a recoverable
 *   tool error the model sees and adapts to.
 *
 * The parked-tool-round model is shared with the stream-json transport in
 * {@link module:dsh-antigravity-native/session-base}: agy blocks inside the
 * MCP dispatch while the harness runs the tools, so a tool announcement plus
 * the MCP `tools/call` dispatch (or quiescence as a fallback) parks the turn
 * and the next call resumes it. `turnUsage` accumulates across the internal
 * LLM calls of one prompt (and resets on the next `session/prompt`); the
 * shared accounting reduces each report to the current call's usage.
 *
 * @module dsh-antigravity-native/acp
 */

import { readFileSync } from 'node:fs'
import { AgyNoticeStream, llmError } from './errors.js'
import { clampEffort } from './effort.js'
import { harnessNameOf } from './tools.js'
import { QUIESCE_MS, SessionBase, num, stoppedError } from './session-base.js'

const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** Same ACP client identifier T3 Code presents to agy (pingdotgg/t3code). */
const CLIENT_INFO = { name: 't3-code', title: 'T3 Code', version: PACKAGE.version }

/** agy's `thought_level` option vocabulary, in canonical order. */
const ACP_EFFORTS = ['low', 'medium', 'high', 'xhigh']

const VARIANT_SUFFIX = /^(.*)-(low|medium|high|xhigh|max)$/

/** Split a variant model id (`gemini-4-carbon-high`) into its base and level. */
export function splitVariant(id) {
  if (typeof id !== 'string') return undefined
  const match = id.match(VARIANT_SUFFIX)
  return match === null ? undefined : { base: match[1], level: match[2] }
}

/**
 * The host's effort level as an ACP `thought_level` value.
 *
 * agy's ACP option list has no `none` and no `max`: `max` folds down to its
 * closest level, `none` (thinking off) to the lowest one.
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

/**
 * Turn a non-success ACP stop reason into a classified error. Successful and
 * max-token endings return undefined because they are ordinary results.
 */
export function stopReasonError(reason) {
  if (reason === undefined || reason === null || reason === 'end_turn' || reason === 'max_tokens' || reason === 'max_tokens_turn') {
    return undefined
  }
  if (reason === 'refusal') return llmError('Antigravity refused to complete the request (stopReason: refusal).', 'PROVIDER_ERROR')
  if (reason === 'cancelled') return llmError('Antigravity cancelled the turn.', 'PROVIDER_ERROR')
  if (reason === 'max_turn_requests') {
    return llmError('Antigravity stopped after reaching the maximum number of turns for this prompt.', 'PROVIDER_ERROR')
  }
  return llmError(`Antigravity stopped the turn unexpectedly (stopReason: ${String(reason)}).`, 'PROVIDER_ERROR')
}

/** The allow option id of a permission request; rejecting ends agy's turn. */
function permissionChoice(options) {
  if (Array.isArray(options)) {
    for (const option of options) {
      if (option?.optionId === 'allow') return 'allow'
    }
    for (const option of options) {
      if (typeof option?.kind === 'string' && option.kind.startsWith('allow') && typeof option.optionId === 'string') {
        return option.optionId
      }
    }
    for (const option of options) {
      if (
        typeof option?.optionId === 'string' &&
        !(typeof option?.kind === 'string' && option.kind.startsWith('reject'))
      ) {
        return option.optionId
      }
    }
  }
  return 'allow'
}

/** The id of one entry from `models.availableModels`. */
function modelIdOf(item) {
  if (typeof item === 'string') return item
  if (item === null || typeof item !== 'object') return undefined
  const id = item.modelId ?? item.id ?? item.value
  return typeof id === 'string' ? id : undefined
}

/** Normalize the config option collection from either array or map shape. */
function normalizeConfigOptions(value) {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).map(([id, option]) => ({
      id,
      ...(option !== null && typeof option === 'object' ? option : {}),
    }))
  }
  return []
}

/** Values offered by one config option. */
function optionValues(configOptions, id) {
  const option = configOptions.find((item) => (item?.id ?? item?.configId) === id)
  const values = option?.options ?? option?.values
  if (!Array.isArray(values)) return []
  return values.map((item) => (typeof item === 'string' ? item : item?.value)).filter((value) => typeof value === 'string')
}

export class AcpSession extends SessionBase {
  /**
   * @param {{child: import('node:child_process').ChildProcessWithoutNullStreams, stderrTail: () => string, cwd: string, tools: readonly {name: string}[], quiesceMs?: number, model?: string, effort?: string, mcpServers?: readonly any[], resumeSessionId?: string, log?: any, onContextWindow?: (size: number) => void}} input
   */
  constructor({
    child,
    stderrTail,
    cwd,
    tools,
    quiesceMs = QUIESCE_MS,
    model,
    effort,
    mcpServers = [],
    resumeSessionId,
    log,
    onContextWindow,
  }) {
    super({
      child,
      stderrTail,
      tools,
      quiesceMs,
      log,
      traceLabel: 'acp',
      unparsableLabel: 'acp stdout',
      writeErrorLabel: 'antigravity-native: acp stdin write failed',
    })
    this.cwd = cwd
    this.model = model
    this.effort = effort
    this.mcpServers = mcpServers
    this.resumeSessionId = resumeSessionId
    this.onContextWindow = onContextWindow
    /** The model's context window as agy's latest usage_update reported it (`size`). */
    this.contextWindowSize = undefined
    /** The ACP session id; doubles as the conversation id for the record store. */
    this.conversationId = undefined
    /** Session capabilities published by session/new or session/resume. */
    this.availableModels = []
    this.configOptions = []
    this.modes = undefined
    this.selectedModel = undefined
    this.selectedEffort = undefined
    /** Outgoing JSON-RPC requests awaiting their response. */
    this.pendingRequests = new Map()
    this.nextId = 1
    this.promptId = undefined
    /** The prompt response's error, if the turn failed. */
    this.promptError = undefined
    /** Buffered candidate warning text for the current assistant message id. */
    this.notice = undefined
    void this.#handshake()
  }

  _onSpawnError(error) {
    this.#failPending(error)
  }

  _onExitError(error) {
    this.#failPending(error)
  }

  #failPending(error) {
    for (const [id, entry] of [...this.pendingRequests]) {
      this.pendingRequests.delete(id)
      entry.reject(error)
    }
  }

  /** Send one JSON-RPC request and resolve with its result. */
  #request(method, params) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject, method })
      try {
        this._write({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        this.pendingRequests.delete(id)
        reject(error)
      }
    })
  }

  /** Fire-and-forget JSON-RPC notification. */
  #notify(method, params) {
    try {
      this._write({ jsonrpc: '2.0', method, params })
    } catch {
      // The pipe may already be gone; teardown reports the exit.
    }
  }

  #parseSession(created) {
    const rawModels = created?.models?.availableModels ?? created?.availableModels
    this.availableModels = Array.isArray(rawModels) ? rawModels.map(modelIdOf).filter((id) => typeof id === 'string') : []
    this.configOptions = normalizeConfigOptions(created?.configOptions)
    this.modes = created?.modes
  }

  #variantLevels(base) {
    const levels = []
    for (const id of this.availableModels) {
      const split = splitVariant(id)
      if (split?.base === base && !levels.includes(split.level)) levels.push(split.level)
    }
    return levels
  }

  #thoughtLevels() {
    return optionValues(this.configOptions, 'thought_level')
  }

  /**
   * Decide which model id and/or thought_level to send for the requested pair.
   *
   * Variant-capable families use the variant id that encodes the clamped
   * effort and skip thought_level entirely; base-only families keep the base
   * id and set a validated thought_level. Explicit variant ids are sent as-is
   * and never combined with an effort that could contradict the suffix.
   */
  #planTargets(model, effort) {
    const requested = typeof model === 'string' && model.length > 0 && model !== 'auto' ? model : undefined
    if (requested === undefined) return { modelId: undefined, thought: undefined }
    const explicitVariant = splitVariant(requested)
    if (explicitVariant !== undefined) return { modelId: requested, thought: undefined }
    const wanted = acpEffort(effort)
    if (wanted === undefined) return { modelId: requested, thought: undefined }
    const variants = this.#variantLevels(requested)
    if (variants.length > 0) {
      const level = clampEffort(variants, wanted)
      const candidate = `${requested}-${level}`
      return { modelId: this.availableModels.includes(candidate) ? candidate : requested, thought: undefined }
    }
    const offered = this.#thoughtLevels()
    const level = clampEffort(offered.length > 0 ? offered : ACP_EFFORTS, wanted)
    return { modelId: requested, thought: level }
  }

  async #applyModelEffort(model, effort) {
    const plan = this.#planTargets(model, effort)
    if (plan.modelId !== undefined && plan.modelId !== this.selectedModel) {
      await this.#request('session/set_model', { sessionId: this.conversationId, modelId: plan.modelId })
      this.selectedModel = plan.modelId
      // A model switch may reset the agent's thought level; always re-send a
      // requested config option on the new model instead of trusting the old
      // selection.
      this.selectedEffort = undefined
    }
    if (plan.thought !== undefined && plan.thought !== this.selectedEffort) {
      try {
        await this.#request('session/set_config_option', {
          sessionId: this.conversationId,
          // agy reads the option key as `configId`, not the spec's `optionId`.
          configId: 'thought_level',
          value: plan.thought,
        })
        this.selectedEffort = plan.thought
      } catch (error) {
        // The published option list can still disagree with the model; a
        // clamping rejection is a warning, every other failure is fatal.
        if (error?.rpcCode === -32602) {
          this.log?.warn?.('antigravity-native: agy rejected thought_level %s for %s: %s', plan.thought, model, error.message)
        } else {
          throw error
        }
      }
    }
  }

  /** Switch model/effort in the live session without restarting agy. */
  async setModelEffort(model, effort) {
    if (this.ended || this.exited) throw stoppedError()
    await this.#applyModelEffort(model, effort)
    this.model = model
    this.effort = effort
  }

  /** initialize → session/new|resume → model and effort, in that order. */
  async #handshake() {
    try {
      await this.#request('initialize', {
        protocolVersion: 1,
        clientInfo: CLIENT_INFO,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      })
      const created =
        this.resumeSessionId !== undefined
          ? await this.#request('session/resume', {
              sessionId: this.resumeSessionId,
              cwd: this.cwd,
              mcpServers: this.mcpServers,
            })
          : await this.#request('session/new', { cwd: this.cwd, mcpServers: this.mcpServers })
      this.#parseSession(created)
      if (typeof created?.sessionId === 'string') this.conversationId = created.sessionId
      if (this.conversationId === undefined) this.conversationId = this.resumeSessionId
      if (this.conversationId === undefined) throw llmError('Antigravity did not return an ACP session id.', 'PROVIDER_ERROR')
      await this.#applyModelEffort(this.model, this.effort)
      this._markReady({ type: 'init', conversation_id: this.conversationId })
    } catch (error) {
      this._failReady(error)
    }
  }

  /** Route one parsed JSON-RPC message. */
  _handleMessage(message) {
    if (typeof message.method === 'string') {
      if (message.method === 'session/request_permission' && message.id !== undefined) {
        this.#permission(message)
      } else if (message.method === 'session/update') {
        this.#update(message.params)
      } else if (message.id !== undefined) {
        // A server-initiated request we do not implement must get an explicit
        // JSON-RPC error; silently dropping it leaves agy waiting forever.
        this.#notifyError(message.id, -32601, `Method not found: ${message.method}`)
      }
      return
    }
    if (message.id === undefined) return
    const entry = this.pendingRequests.get(message.id)
    if (entry === undefined) return
    this.pendingRequests.delete(message.id)
    if (message.error !== undefined && message.error !== null) {
      const text = typeof message.error.message === 'string' ? message.error.message : JSON.stringify(message.error)
      const error = llmError(`Antigravity failed (${entry.method}): ${text}`, 'PROVIDER_ERROR')
      if (typeof message.error.code === 'number') error.rpcCode = message.error.code
      if (message.error.data !== undefined) error.rpcData = message.error.data
      entry.reject(error)
      return
    }
    entry.resolve(message.result)
  }

  #notifyError(id, code, message) {
    try {
      this._write({ jsonrpc: '2.0', id, error: { code, message } })
    } catch {
      // The pipe may already be gone.
    }
  }

  /**
   * Answer a permission request for an action that reached the client gate.
   *
   * A rejection or JSON-RPC error here ends agy's turn immediately after the
   * reasoning it has already streamed, with no reply. Policy is therefore
   * enforced in the launch-time settings file, where agy answers a denied
   * built-in with an ordinary tool error the model can recover from. This gate
   * must always choose an allow option.
   */
  #permission(message) {
    const toolCall = message.params?.toolCall
    const name = typeof toolCall?.name === 'string' ? toolCall.name : undefined
    this.log?.debug?.('antigravity-native: acp permission allow for %s', name ?? 'unknown')
    const choice = permissionChoice(message.params?.options)
    try {
      this._write({
        jsonrpc: '2.0',
        id: message.id,
        result: { outcome: { outcome: 'selected', optionId: choice } },
      })
    } catch (error) {
      this.log?.debug?.('antigravity-native: acp permission reply failed: %s', error.message)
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
        if (text !== undefined && text.length > 0) this._deliver({ type: 'thought_delta', text, messageId: update.messageId })
        return
      case 'agent_message_chunk':
        if (typeof text === 'string' && text.length > 0) {
          const noticeError = this.#noticeText(text, update.messageId)
          if (noticeError !== undefined) this.#abortPrompt(noticeError)
        }
        return
      case 'tool_call':
      case 'tool_call_update': {
        if (typeof update.toolCallId !== 'string') return
        this._deliver({
          type: kind === 'tool_call' ? 'tool_call' : 'tool_call_update',
          toolCallId: update.toolCallId,
          name: update.name,
          args: update.args,
          status: update.status,
        })
        return
      }
      case 'usage_update': {
        const size = update.size
        if (Number.isSafeInteger(size) && size > 0 && size !== this.contextWindowSize) {
          this.contextWindowSize = size
          this.onContextWindow?.(size)
        }
        const turn = update._meta?.antigravity?.turnUsage
        if (turn === null || typeof turn !== 'object') return
        this._recordUsage(turn)
        this._deliver({ type: 'usage' })
        return
      }
      default:
        return
    }
  }

  /** Send the user input that starts a turn. */
  begin(content) {
    if (this.ended || this.exited || this.stopping !== undefined) throw stoppedError()
    if (this.conversationId === undefined) throw stoppedError()
    // agy resets `_meta.antigravity.turnUsage` for every session/prompt; it is
    // cumulative only across the internal calls of this one prompt.
    this._resetCumulativeUsage()
    this.notice = undefined
    this.promptId = this.nextId++
    const id = this.promptId
    this.pendingRequests.set(id, {
      resolve: (result) => this.#promptResult(result),
      reject: (error) => this.#promptFailed(error),
      method: 'session/prompt',
    })
    this._write({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: this.conversationId, prompt: content } })
  }

  #promptResult(result) {
    this.promptId = undefined
    this.promptError = undefined
    this._recordUsage(result?.usage)
    const noticeError = this.#flushNotice()
    if (noticeError !== undefined) {
      this.promptError = noticeError
      this._deliver({ type: 'result', _error: noticeError })
      return
    }
    const error = stopReasonError(result?.stopReason)
    if (error !== undefined) {
      this.promptError = error
      this._deliver({ type: 'result', _error: error })
      return
    }
    const event = { type: 'result', stop_reason: stopReasonOf(result?.stopReason), conversation_id: this.conversationId }
    this._deliver(event)
  }

  #promptFailed(error) {
    this.promptId = undefined
    this.promptError = error
    this.notice = undefined
    this._deliver({ type: 'result', _error: error })
  }

  /**
   * Feed one agent_message_chunk through the in-band notice filter.
   * Returns a classified error when the message must abort the prompt.
   */
  #noticeText(text, messageId) {
    if (this.notice !== undefined && this.notice.messageId !== messageId) {
      const flushed = this.#flushNotice()
      if (flushed !== undefined) return flushed
    }
    if (this.notice === undefined) {
      this.notice = { messageId, stream: new AgyNoticeStream() }
    }
    const result = this.notice.stream.push(text)
    if (result.error !== undefined) {
      this.notice = undefined
      return result.error
    }
    if (result.text !== undefined) {
      this._deliver({ type: 'message_delta', text: result.text, messageId })
    }
    return undefined
  }

  /** Finish the current message: emit any buffered chat, or return a classified error. */
  #flushNotice() {
    const pending = this.notice
    if (pending === undefined) return undefined
    this.notice = undefined
    const result = pending.stream.finish()
    if (result.error !== undefined) return result.error
    if (result.text !== undefined) {
      this._deliver({ type: 'message_delta', text: result.text, messageId: pending.messageId })
    }
    return undefined
  }

  /**
   * End the running prompt after an in-band API failure, cancelling agy's
   * turn so it does not keep streaming into a response nobody will use.
   */
  #abortPrompt(error) {
    this.notice = undefined
    if (this.conversationId !== undefined) this.#notify('session/cancel', { sessionId: this.conversationId })
    const id = this.promptId
    if (id !== undefined) {
      const entry = this.pendingRequests.get(id)
      if (entry !== undefined) {
        this.pendingRequests.delete(id)
        entry.reject(error)
        return
      }
    }
    this.promptError = error
    this._deliver({ type: 'result', _error: error })
  }

  _consumeResult(message, onMessage) {
    const failure = this.promptError ?? message._error
    this.outcome = failure === undefined ? { kind: 'done', result: message } : { kind: 'error', error: failure }
    // A failed turn must never surface as a normal result/finish.
    if (failure !== undefined) throw failure
    onMessage?.(message)
    return message
  }

  _announcesTool(message, tools) {
    if (message.type !== 'tool_call') return false
    const name = message.name
    return (
      typeof name === 'string' &&
      message.status !== 'completed' &&
      message.status !== 'failed' &&
      harnessNameOf(name, message.args, tools) !== undefined
    )
  }

  _parseUsage(usage) {
    return {
      input: num(usage.inputTokens, usage.input_tokens),
      output: num(usage.outputTokens, usage.output_tokens),
      read: num(usage.cachedReadTokens, usage.cached_read_tokens, usage.cache_read_input_tokens),
      write: num(usage.cachedWriteTokens, usage.cache_creation_input_tokens),
      reasoning: num(usage.thoughtTokens, usage.thinking_tokens, usage.reasoning_tokens),
    }
  }

  /** Cancel the running turn; bounded so a wedged child cannot hang teardown. */
  async interrupt() {
    if (this.ended || this.exited || this.conversationId === undefined) return
    this.#notify('session/cancel', { sessionId: this.conversationId })
  }
}
