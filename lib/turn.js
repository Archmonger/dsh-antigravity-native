/**
 * Convert one Antigravity turn into the harness's stream chunks.
 *
 * Antigravity streams `step_update` events: text arrives as `text_delta`
 * fragments inside an `agent_response` step, and tool calls as `tool_info`
 * records inside a `tool` step. There are no block ids and no explicit block
 * boundaries, so block starts and ends are derived from the step lifecycle:
 * the first delta opens a block, a step change or completion closes it.
 *
 * Tool calls are emitted the moment the child announces one, because the MCP
 * dispatch may already be waiting for the harness's answer; the call id is
 * generated here, since the wire protocol carries none.
 *
 * @module dsh-antigravity-agent/turn
 */

import { randomUUID } from 'node:crypto'
import { harnessArgumentsOf, harnessNameOf } from './tools.js'

/**
 * One harness step's worth of chunks.
 */
export class Turn {
  /**
   * @param {{tools: readonly any[], pending: import('./tools.js').PendingTools, session: import('./session.js').AgySession}} input
   */
  constructor({ tools, pending, session }) {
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
      this.#closeText(chunks)
      this.lastStepType = stepType
    }
    if (message.tool_info !== undefined && message.tool_info !== null) {
      this.#toolInfo(message.tool_info, chunks)
    }
    const text = typeof message.text_delta === 'string' ? message.text_delta : undefined
    if (text !== undefined && text.length > 0) this.#text(text, 'text', chunks)
    const thinking =
      typeof message.thinking_delta === 'string'
        ? message.thinking_delta
        : typeof message.thinking === 'string'
          ? message.thinking
          : undefined
    if (thinking !== undefined && thinking.length > 0) this.#text(thinking, 'reasoning', chunks)
    if (state === 'DONE') this.#closeText(chunks)
  }

  /**
   * Append streamed text, tolerating builds that resend the whole block.
   *
   * A delta that starts with everything accumulated so far and extends it is
   * treated as the full block; the suffix is what gets emitted.
   */
  #text(text, kind, chunks) {
    if (this.open === undefined || this.open.kind !== kind) {
      this.#closeText(chunks)
      const entry = { index: this.nextIndex++, kind, text: '' }
      this.open = entry
      chunks.push({ type: 'block-start', index: entry.index, blockType: kind })
    }
    let delta = text
    if (delta !== this.open.text && this.open.text.startsWith(delta) === false && this.open.text.length > 0 && delta.startsWith(this.open.text)) {
      delta = delta.slice(this.open.text.length)
    }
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
    const id = `agy-${randomUUID()}`
    this.pending.expect(id, name)
    const args = JSON.stringify(harnessArgumentsOf(info.name, info.parameters) ?? {})
    const index = this.nextIndex++
    chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
    chunks.push({ type: 'tool-call-delta', index, id, name, argumentsDelta: args })
    chunks.push({ type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } })
    this.reply.push({ type: 'tool-call', id, name, arguments: args })
  }

  #result(message, chunks) {
    // Usage was already recorded from the cumulative result report when the
    // session accepted the event; this step only publishes it.
    if (this.finished) return chunks
    this.#closeText(chunks)
    this.finished = true
    const usage = this.session.usageSnapshot()
    if (usage.inputTokens > 0 || usage.outputTokens > 0 || usage.totalTokens !== undefined) {
      chunks.push({ type: 'usage', usage })
    }
    const finishReason = message.stop_reason ?? message.finish_reason
    chunks.push({
      type: 'finish',
      reason: finishReason === 'max_tokens' ? { kind: 'max-tokens' } : { kind: 'stop' },
    })
  }
}
