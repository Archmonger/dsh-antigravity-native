/**
 * Convert one Antigravity turn into the harness's stream chunks.
 *
 * Antigravity streams `step_update` events: text arrives as `text_delta`
 * fragments inside an `agent_response` step, and tool calls as `tool_info`
 * records inside a `tool` step. There are no block ids and no explicit block
 * boundaries, so block starts and ends are derived from the step lifecycle:
 * the first delta opens a block, a step change or completion closes it.
 *
 * The ACP transport (`lib/acp.js`) feeds the same Turn normalized events
 * instead: `thought_delta` and `message_delta` carry streamed reasoning and
 * text with a `messageId` grouping, and `tool_call` replaces the `tool_info`
 * announcement. Blocks there are grouped by `messageId`, not by step.
 *
 * Tool calls are emitted the moment the child announces one, because the MCP
 * dispatch may already be waiting for the harness's answer; the call id is
 * generated here, since the wire protocol carries none.
 *
 * @module dsh-antigravity-native/turn
 */

import { randomUUID } from 'node:crypto'
import { AgyNoticeStream, llmError, resultError } from './errors.js'
import { harnessArgumentsOf, harnessNameOf, stripAgyMetaArgs } from './tools.js'

/**
 * One harness step's worth of chunks.
 */
export class Turn {
  /**
   * @param {{tools: readonly any[], pending: import('./tools.js').PendingTools, session: import('./session.js').AgySession, filterNotices?: boolean}} input
   */
  constructor({ tools, pending, session, filterNotices = false }) {
    this.tools = tools
    this.pending = pending
    this.session = session
    this.nextIndex = 0
    /** @type {{index: number, kind: 'text' | 'reasoning', text: string} | undefined} */
    this.open = undefined
    /** @type {object[]} */
    this.reply = []
    this.calledTools = false
    this.finished = false
    this.lastStepType = undefined
    /** Stream-json has no message ids: hold a candidate warning until the step ends. */
    this.notice = filterNotices ? new AgyNoticeStream() : undefined
    /** ACP `toolCallId`s already announced, so updates do not re-emit. */
    this.seenCalls = new Set()
  }

  /** The assistant blocks this turn produced, for the history fingerprint. */
  get replyBlocks() {
    return this.reply
  }

  /**
   * Translate one parsed event.
   *
   * @param {any} message - parsed `agy` event or the synthetic quiesce marker.
   * @returns {object[]} stream chunks to yield in order.
   */
  push(message) {
    const chunks = []
    if (message === null || typeof message !== 'object') return chunks
    if (message._quiesce === true) {
      // The stream went quiet while a tool dispatch was parked: the batch of
      // announced calls is complete and the harness must run them.
      if (!this.calledTools || this.finished) return chunks
      this.#flushNotice(chunks)
      this.#closeText(chunks)
      this.finished = true
      const usage = this.session.usageSnapshot()
      if (usage.inputTokens > 0 || usage.outputTokens > 0 || usage.totalTokens !== undefined) {
        chunks.push({ type: 'usage', usage })
      }
      chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } })
      return chunks
    }
    switch (message.type) {
      case 'init':
        this.#init(message, chunks)
        return chunks
      case 'step_update':
        this.#stepUpdate(message, chunks)
        return chunks
      case 'result':
        this.#result(message, chunks)
        return chunks
      case 'thought_delta':
        this.#delta(message.text, 'reasoning', message.messageId, chunks)
        return chunks
      case 'message_delta':
        this.#delta(message.text, 'text', message.messageId, chunks)
        return chunks
      case 'tool_call':
        this.#acpToolCall(message, chunks)
        return chunks
      case 'usage':
        // A mid-turn usage report: republish the snapshot as a usage chunk.
        // DSH folds the LAST usage chunk of a stream into its meter, so a
        // fresh chunk per agy `usage_update` is what keeps the displayed
        // context occupancy moving while one turn runs for minutes.
        if (!this.finished) {
          const usage = this.session.usageSnapshot()
          if (usage.inputTokens > 0 || usage.outputTokens > 0 || usage.totalTokens !== undefined) {
            chunks.push({ type: 'usage', usage })
          }
        }
        return chunks
      default:
        return chunks
    }
  }

  #init(message, chunks) {
    // When the init event names its MCP servers, verify ours connected; when it
    // does not carry that field, the connection is verified by the live spike.
    const servers = Array.isArray(message.mcp_servers) ? message.mcp_servers : undefined
    if (servers !== undefined) {
      const harness = servers.find((server) => server?.name === 'dsh-harness')
      if (harness !== undefined && harness.status !== undefined && harness.status !== 'connected') {
        throw new Error(`The harness tool server did not connect to Antigravity (status: ${String(harness.status)})`)
      }
    }
    void chunks
  }

  #stepUpdate(message, chunks) {
    const stepType = typeof message.step_type === 'string' ? message.step_type : undefined
    const state = typeof message.state === 'string' ? message.state : undefined
    if (stepType !== undefined && stepType !== this.lastStepType) {
      this.#flushNotice(chunks)
      this.#closeText(chunks)
      this.lastStepType = stepType
    }
    if (message.tool_info !== undefined && message.tool_info !== null) {
      this.#flushNotice(chunks)
      this.#toolInfo(message.tool_info, chunks)
    }
    const text = typeof message.text_delta === 'string' ? message.text_delta : undefined
    if (text !== undefined && text.length > 0) this.#forwardText(text, chunks)
    const thinking =
      typeof message.thinking_delta === 'string'
        ? message.thinking_delta
        : typeof message.thinking === 'string'
          ? message.thinking
          : undefined
    if (thinking !== undefined && thinking.length > 0) this.#text(thinking, 'reasoning', chunks, undefined)
    if (state === 'DONE') {
      this.#flushNotice(chunks)
      this.#closeText(chunks)
    }
  }

  /** Route assistant text through the notice filter when this transport enables it. */
  #forwardText(text, chunks) {
    if (this.notice === undefined) {
      this.#text(text, 'text', chunks, undefined)
      return
    }
    const result = this.notice.push(text)
    if (result.error !== undefined) throw result.error
    if (result.text !== undefined) this.#text(result.text, 'text', chunks, undefined)
  }

  /** Flush a held candidate; a standalone agy notice becomes a classified error. */
  #flushNotice(chunks) {
    if (this.notice === undefined) return
    const result = this.notice.finish()
    if (result.error !== undefined) throw result.error
    if (result.text !== undefined) this.#text(result.text, 'text', chunks, undefined)
  }

  #delta(text, kind, messageId, chunks) {
    if (typeof text !== 'string' || text.length === 0) return
    this.#text(text, kind, chunks, messageId)
  }

  /**
   * Append streamed text, tolerating builds that resend the whole block.
   *
   * A delta that starts with everything accumulated so far and extends it is
   * treated as the full block; the suffix is what gets emitted.
   */
  #text(text, kind, chunks, messageId) {
    // ACP groups streamed deltas by the agent's messageId: a new id inside the
    // same kind closes the previous block, the way a step change does here.
    const regrouped =
      messageId !== undefined && this.open !== undefined && this.open.messageId !== undefined && this.open.messageId !== messageId
    if (this.open === undefined || this.open.kind !== kind || regrouped) {
      this.#closeText(chunks)
      const entry = { index: this.nextIndex++, kind, text: '', ...(messageId !== undefined ? { messageId } : {}) }
      this.open = entry
      chunks.push({ type: 'block-start', index: entry.index, blockType: kind })
    }
    let delta = text
    if (this.open.text.length > 0 && delta === this.open.text) return
    if (this.open.text.length > 0 && delta.startsWith(this.open.text)) delta = delta.slice(this.open.text.length)
    if (delta.length === 0) return
    this.open.text += delta
    chunks.push({ type: kind === 'text' ? 'text-delta' : 'reasoning-delta', index: this.open.index, text: delta })
  }

  #closeText(chunks) {
    if (this.open === undefined) return
    const { index, kind, text } = this.open
    this.open = undefined
    if (text.length === 0) return
    this.reply.push({ type: kind, text })
    chunks.push({ type: 'block-end', index, block: { type: kind, text } })
  }

  #toolInfo(info, chunks) {
    const name = harnessNameOf(info.name, info.parameters, this.tools)
    // A call to a tool the harness did not offer is answered by Antigravity
    // itself; it never reaches the harness and does not end the step.
    if (name === undefined) return
    const reported = typeof info.output !== 'undefined' || typeof info.error !== 'undefined'
    // An announcement never carries output: a `tool_info` with one is the
    // completion echo of a call already announced (possibly by an earlier
    // Turn of the same parked round, which has no memory of it).
    if (reported) return
    this.calledTools = true
    this.#closeText(chunks)
    const tool = this.tools.find((item) => item.name === name)
    const argsObject = stripAgyMetaArgs(harnessArgumentsOf(info.name, info.parameters) ?? {}, tool) ?? {}
    const args = JSON.stringify(argsObject)
    const id = `agy-${randomUUID()}`
    this.pending.expect(id, name, argsObject)
    const index = this.nextIndex++
    chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
    chunks.push({ type: 'tool-call-delta', index, id, name, argumentsDelta: args })
    chunks.push({ type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } })
    this.reply.push({ type: 'tool-call', id, name, arguments: args })
  }

  /**
   * Announce a tool call the ACP transport reported.
   *
   * agy emits `tool_call` for every tool it runs, built-ins included; only the
   * ones that map to a harness tool are announced to the UI. Updates for the
   * same `toolCallId` (in_progress, completed) are ignored: the dispatch and
   * its result travel over the MCP bridge, not over the update stream.
   */
  #acpToolCall(message, chunks) {
    const callId = typeof message.toolCallId === 'string' ? message.toolCallId : undefined
    if (callId === undefined || this.seenCalls.has(callId)) return
    this.seenCalls.add(callId)
    if (message.status === 'completed' || message.status === 'failed') return
    this.#toolInfo({ name: message.name, parameters: message.args }, chunks)
  }

  #result(message, chunks) {
    // Usage was already recorded from the cumulative result report when the
    // session accepted the event; this step only publishes it.
    if (this.finished) return chunks
    this.#flushNotice(chunks)
    const failure = message._error ?? resultError(message)
    if (failure !== undefined) throw failure
    this.#closeText(chunks)
    this.finished = true
    const usage = this.session.usageSnapshot()
    if (usage.inputTokens > 0 || usage.outputTokens > 0 || usage.totalTokens !== undefined) {
      chunks.push({ type: 'usage', usage })
    }
    const finishReason = message.stop_reason ?? message.finish_reason
    // A turn that ends at a clean stop without ever emitting text or a tool
    // call means the agent stopped internally mid-thought (the failure mode
    // a declined client permission once caused: agy reported a clean turn
    // after killing the tool step). Surface it as an error instead of an
    // empty "completed" turn. A failed prompt (`_error` or a failed result
    // the session layer turns into a typed error) and max-tokens endings
    // are handled elsewhere and must not be masked.
    if (
      message._error === undefined &&
      resultError(message) === undefined &&
      finishReason !== 'max_tokens' &&
      !this.reply.some((block) => block.type === 'text' || block.type === 'tool-call')
    ) {
      throw llmError(
        'Antigravity ended the turn without any reply content (only reasoning streamed) — the agent stopped internally; check the agy log for the cause.',
        'PROVIDER_ERROR',
      )
    }
    chunks.push({
      type: 'finish',
      reason: finishReason === 'max_tokens' ? { kind: 'max-tokens' } : { kind: 'stop' },
    })
  }
}
