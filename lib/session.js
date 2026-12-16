/**
 * The `stream-json` transport: one live `agy` process, held open across the
 * harness calls a tool round needs.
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
 * - **MCP dispatch / quiescence**: the MCP `tools/call` dispatch is the
 *   boundary signal; stream silence for {@link QUIESCE_MS} is the fallback.
 * - **Cumulative usage**: the terminal `result` reports conversation-wide
 *   totals. The shared accounting turns each report into the current call's
 *   usage (the delta against the previous report).
 *
 * Process lifecycle, buffering, parking and usage accounting are shared with
 * the ACP transport in {@link module:dsh-antigravity-native/session-base}.
 *
 * @module dsh-antigravity-native/session
 */

import { spawn } from 'node:child_process'
import { resultError } from './errors.js'
import { harnessNameOf } from './tools.js'
import { QUIESCE_MS, SessionBase, num, stoppedError } from './session-base.js'

export { QUIESCE_MS, withTimeout, withDeadline, abortError, stoppedError } from './session-base.js'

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

export class AgySession extends SessionBase {
  /**
   * @param {{child: import('node:child_process').ChildProcessWithoutNullStreams, stderrTail: () => string, conversationId?: string, tools: number, quiesceMs?: number, log?: any}} input
   */
  constructor({ child, stderrTail, conversationId, tools, quiesceMs = QUIESCE_MS, log }) {
    super({ child, stderrTail, tools, quiesceMs, log })
    this.conversationId = conversationId
    this.toolCount = tools
    this.initialized = false
    /** Diagnostics kept until the terminal result. */
    this.diagnostics = {}
  }

  /** Handle one flat/normalized `stream-json` event. */
  _handleMessage(raw) {
    let event = normalizeEvent(raw)
    if (!this.initialized) {
      this.initialized = true
      if (typeof event.conversation_id === 'string') this.conversationId = event.conversation_id
      this._markReady(event)
    }
    if (event.type === 'result') {
      if (typeof event.conversation_id === 'string') this.conversationId = event.conversation_id
      this._recordUsage(event.usage)
    }
    this._deliver(event)
  }

  _consumeResult(message, onMessage) {
    const failure = resultError(message)
    this.outcome = failure === undefined ? { kind: 'done', result: message } : { kind: 'error', error: failure }
    onMessage?.(message)
    // A failed turn must never surface as a normal result/finish.
    if (failure !== undefined) throw failure
    return message
  }

  _announcesTool(message, tools) {
    if (message.type !== 'step_update') return false
    const info = message.tool_info
    return (
      info !== undefined &&
      typeof info?.name === 'string' &&
      info.output === undefined &&
      harnessNameOf(info.name, info.parameters, tools) !== undefined
    )
  }

  _parseUsage(usage) {
    return {
      input: num(usage.input_tokens, usage.inputTokens, usage.prompt_token_count),
      output: num(usage.output_tokens, usage.outputTokens, usage.candidates_token_count),
      read: num(usage.cache_read_tokens, usage.cached_tokens, usage.cached_content_token_count, usage.cache_read_input_tokens),
      write: num(usage.cache_creation_input_tokens),
      reasoning: num(usage.thoughts_token_count, usage.thinking_tokens, usage.reasoning_tokens),
    }
  }

  /** Send the user input that starts a turn. */
  begin(content) {
    if (this.ended || this.exited || this.stopping !== undefined) throw stoppedError()
    this._write({ event: 'user', message: { content } })
  }

  _shouldInterrupt() {
    return this.initialized && !this.ended
  }

  /** Interrupt the running turn; an unknown event is ignored by agy. */
  async interrupt() {
    if (this.ended) return
    try {
      this._write({ event: 'interrupt' })
    } catch {
      // The pipe may already be gone.
    }
  }
}
