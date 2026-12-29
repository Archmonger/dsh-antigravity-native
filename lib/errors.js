/**
 * Provider failures with the harness's error vocabulary.
 *
 * `@deepseek-ai/dsh-llm` is a host package, not one this bundle ships. It is
 * imported dynamically: when the host resolver offers it, its `LlmError` carries
 * the taxonomy the UI understands; when it does not, a local error with the same
 * `code`/`failure` fields keeps the provider working.
 *
 * @module dsh-antigravity-native/errors
 */

/** Local stand-in with the fields DSH's `LlmError` publishes. */
export class AntigravityError extends Error {
  constructor(message, code, options = {}) {
    super(message, options)
    this.name = 'AntigravityError'
    this.code = code
    this.failure = {
      message,
      code,
      ...(typeof options.status === 'number' ? { status: options.status } : {}),
      ...(typeof options.providerRetryAfterMs === 'number'
        ? { providerRetryAfterMs: options.providerRetryAfterMs }
        : {}),
      ...(Number.isSafeInteger(options.offloadImages) && options.offloadImages > 0
        ? { offloadImages: options.offloadImages }
        : {}),
    }
  }
}

/** @type {typeof AntigravityError | undefined} */
let HostError

try {
  const host = await import('@deepseek-ai/dsh-llm')
  if (typeof host.LlmError === 'function') HostError = host.LlmError
} catch {
  // The host does not expose the package to plugins in this installation.
}

/**
 * Build the best available LLM error.
 *
 * @param {string} message - user-facing explanation.
 * @param {string} code - stable machine code.
 * @param {{status?: number, providerRetryAfterMs?: number, offloadImages?: number, cause?: unknown}} [options]
 * @returns {Error} an error the harness can classify.
 */
export function llmError(message, code, options = {}) {
  const ErrorClass = HostError ?? AntigravityError
  return new ErrorClass(message, code, options)
}

/** Whether an error means the user should sign in to the Antigravity CLI. */
export function isAuthCode(code) {
  return code === 'AUTH' || code === 'AUTHENTICATION_FAILED'
}

/** Text patterns that mean "sign in to Google / agy" rather than a request failure. */
const AUTH_TEXT = /\b(sign(?:ed)? (?:in|out)|log ?in|log ?out|unauthenticated|authentication|credentials?|not logged in|please run .?agy)\b/i

/** Text patterns that mean the plan's quota or credits ran out. */
const QUOTA_TEXT = /\b(?:quota|credits?|billing|balance|usage[\s_-]+limit|plan(?:'s)? (?:limit|quota)|limit (?:reached|exceeded)|out of credits)\b/i

/** Text patterns that mean a transient rate limit rather than exhausted quota. */
const RATE_TEXT = /\b(?:rate ?limit|too many requests|slow down)\b/i

/** The agent CLI's own warning/notice line prefix (`⚠ `, not the emoji form `⚠️`). */
const AGY_NOTICE = /^\u26A0\s+/

/**
 * agy sometimes reports an upstream API failure as an ordinary in-band
 * assistant message instead of an ACP error or a failed stopReason:
 *
 *   "⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): ..."
 *
 * Without catching that line the harness would display the warning as the
 * model's answer and complete the step. Match it before delivering text.
 */
const IN_BAND_API_ERROR =
  /^\s*\u26A0\s*(?:API error\s*\(attempt\s+(\d+)\):\s*)?((?:RESOURCE_EXHAUSTED|PERMISSION_DENIED|TOS_VIOLATION|UNAUTHENTICATED|INVALID_ARGUMENT)\s*\(code\s+\d+\):[^\n]*)/i

/** The in-band notice agy prints when a stream is interrupted and retried. */
const IN_BAND_STREAM_INTERRUPTED =
  /^\s*\u26A0\s*The stream was interrupted\.\s*Please continue the task you were working on\.\s*$/i

/**
 * Map warning/error text onto the harness's failure-code vocabulary.
 *
 * @param {string} detail - diagnostic text from agy.
 * @param {string} prefix - message prefix for the constructed error.
 * @returns {Error} classified error.
 */
function classifyErrorText(detail, prefix) {
  const text = detail.trim()
  if (AUTH_TEXT.test(text)) {
    return llmError(`${prefix}: ${text}`, 'AUTH')
  }
  if (QUOTA_TEXT.test(text)) {
    return llmError(`${prefix}: ${text}`, 'QUOTA')
  }
  if (RATE_TEXT.test(text) || /\bRESOURCE_EXHAUSTED\b|\bcode\s+429\b/i.test(text)) {
    return llmError(`${prefix}: ${text}`, 'RATE_LIMIT', { providerRetryAfterMs: 60_000 })
  }
  if (/\bmax(?:imum)? (?:output )?tokens\b/i.test(text)) {
    return llmError('Antigravity stopped at the output-token limit.', 'MAX_TOKENS')
  }
  return llmError(`${prefix}: ${text}`, 'PROVIDER_ERROR')
}

/**
 * Classify an in-band agy API error line into a harness error.
 *
 * @param {string} text - one assistant message chunk.
 * @returns {Error | undefined} classified error, or undefined for ordinary text.
 */
export function inBandApiError(text) {
  if (typeof text !== 'string') return undefined
  const match = IN_BAND_API_ERROR.exec(text)
  if (match === null) return undefined
  const detail = match[2].trim()
  const auth = /^UNAUTHENTICATED/i.test(detail)
  if (auth) return llmError(`Antigravity reported an API error: ${detail}`, 'AUTH')
  return classifyErrorText(detail, 'Antigravity reported an API error')
}

/** Whether a chunk is agy's transient "stream interrupted" notice. */
export function isInBandStreamInterrupted(text) {
  return typeof text === 'string' && IN_BAND_STREAM_INTERRUPTED.test(text)
}

/**
 * Classify a complete standalone agy notice message.
 *
 * The CLI prints its own runtime problems (`Individual quota reached...`,
 * `API error ...`, `Authentication expired...`) as an ordinary assistant text
 * message, but always as a standalone notice beginning with the bare `⚠ `
 * marker. Ordinary model prose that merely contains or starts with the emoji
 * form (`⚠️`) is left alone; a complete message is required so a real answer
 * that happens to start with a warning marker is not misclassified mid-stream.
 *
 * @param {string} text - complete assistant message text.
 * @returns {{ error?: Error, dropped?: boolean } | undefined} classification.
 */
export function classifyAgyNotice(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (trimmed.length === 0 || !AGY_NOTICE.test(trimmed)) return undefined
  // `⚠️` (with VS16) is the emoji form a model may write in prose, not agy's
  // CLI notice prefix.
  if (trimmed.startsWith('\u26A0\uFE0F')) return undefined
  if (IN_BAND_STREAM_INTERRUPTED.test(trimmed)) return { dropped: true }
  const apiError = inBandApiError(trimmed)
  if (apiError !== undefined) return { error: apiError }
  const body = trimmed.replace(/^\u26A0\s+/, '').trim()
  if (body.length === 0) return undefined
  return { error: classifyErrorText(body, 'Antigravity reported a problem') }
}

/**
 * Streaming filter for in-band agy notices.
 *
 * Text is emitted immediately unless the message begins like an agy notice:
 * leading whitespace and a bare `⚠` are held until the message completes (a
 * new message id, turn end, or result), then either classified as an error or
 * flushed as ordinary text. Chunks may split anywhere; known API-error lines
 * are classified as soon as their shape matches so the prompt can be cancelled
 * promptly.
 */
export class AgyNoticeStream {
  constructor() {
    this.mode = 'undecided'
    this.buffer = ''
  }

  reset() {
    this.mode = 'undecided'
    this.buffer = ''
  }

  /**
   * Process one text chunk.
   *
   * @param {string} text
   * @returns {{ text?: string, error?: Error, dropped?: boolean }}
   */
  push(text) {
    if (typeof text !== 'string' || text.length === 0) return {}
    if (this.mode === 'done') return {}
    if (this.mode === 'passthrough') return { text }
    this.buffer += text
    if (this.mode === 'buffering') {
      const early = inBandApiError(this.buffer)
      if (early !== undefined) {
        this.mode = 'done'
        this.buffer = ''
        return { error: early }
      }
      return {}
    }
    const trimmed = this.buffer.replace(/^\s+/, '')
    if (trimmed.length === 0) return {}
    if (!trimmed.startsWith('\u26A0')) {
      this.mode = 'passthrough'
      return { text: this.#take() }
    }
    if (trimmed.startsWith('\u26A0\uFE0F')) {
      this.mode = 'passthrough'
      return { text: this.#take() }
    }
    if (trimmed.length === 1) return {}
    if (!/^\u26A0\s/.test(trimmed)) {
      this.mode = 'passthrough'
      return { text: this.#take() }
    }
    this.mode = 'buffering'
    const early = inBandApiError(this.buffer)
    if (early !== undefined) {
      this.mode = 'done'
      this.buffer = ''
      return { error: early }
    }
    return {}
  }

  /**
   * Finish the current assistant message.
   *
   * @returns {{ text?: string, error?: Error, dropped?: boolean }}
   */
  finish() {
    if (this.mode === 'buffering' || this.mode === 'undecided') {
      const buffered = this.#take()
      const classification = classifyAgyNotice(buffered)
      this.reset()
      if (classification?.error !== undefined) return { error: classification.error }
      if (classification?.dropped === true) return { dropped: true }
      if (buffered.length > 0) return { text: buffered }
    }
    this.reset()
    return {}
  }

  #take() {
    const text = this.buffer
    this.buffer = ''
    return text
  }
}

/**
 * Turn one agy `result` event into a terminal error, or undefined when the
 * turn succeeded.
 *
 * agy reports a terminal `result` per prompt; `status` is the primary signal,
 * the response text carries the reason. agy does not retry failed requests on
 * its own in a way the harness can observe, so a terminal failure here ends
 * the step.
 *
 * @param {any} message - the parsed `result` event.
 * @returns {Error | undefined} terminal failure.
 */
export function resultError(message) {
  const status = typeof message?.status === 'string' ? message.status : undefined
  const ok = status === undefined || status === 'SUCCESS' || status === 'success' || status === 'OK'
  const text = String(message?.response ?? message?.error ?? message?.message ?? '')
  const finishReason = typeof message?.finish_reason === 'string' ? message.finish_reason : undefined

  // A turn whose only action was permission-denied (no response text) failed
  // on the allow-list: surface that instead of an empty success.
  const denied = Array.isArray(message?.denied_actions) ? message.denied_actions : undefined
  if (ok && text.length === 0 && denied !== undefined && denied.length > 0) {
    const names = denied
      .map((entry) =>
        typeof entry?.display_name === 'string'
          ? entry.display_name
          : typeof entry?.action === 'string'
            ? entry.action
            : 'action',
      )
      .join(', ')
    return llmError(
      `Antigravity denied this turn's tool call(s): ${names}. Check the permissions allow-list.`,
      'PROVIDER_ERROR',
    )
  }
  if (ok && text.length === 0 && finishReason !== undefined && !/stop|end_turn|length/i.test(finishReason)) {
    return llmError(`Antigravity ended the turn with "${finishReason}".`, 'PROVIDER_ERROR')
  }
  if (ok) return undefined

  if (AUTH_TEXT.test(text)) {
    return llmError(
      `Antigravity is not signed in for this account. ${text || 'Run `agy` once in a terminal and sign in with your Google account.'}`,
      'AUTH',
    )
  }
  if (QUOTA_TEXT.test(text)) {
    return llmError(`Antigravity reached this plan's quota. ${text}`, 'QUOTA')
  }
  if (RATE_TEXT.test(text)) {
    return llmError(
      `Antigravity reached this plan's rate limit. ${text}`,
      'RATE_LIMIT',
      { providerRetryAfterMs: 60_000 },
    )
  }
  if (finishReason === 'max_tokens' || /max(?:imum)? (?:output )?tokens/i.test(text)) {
    return llmError('Antigravity stopped at the output-token limit.', 'MAX_TOKENS')
  }
  if (text) return llmError(text, 'PROVIDER_ERROR')
  return llmError(`Antigravity could not finish its reply (status: ${status ?? 'unknown'}).`, 'PROVIDER_ERROR')
}
