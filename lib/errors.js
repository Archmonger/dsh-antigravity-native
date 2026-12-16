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
 * @param {{status?: number, providerRetryAfterMs?: number, cause?: unknown}} [options]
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
const LIMIT_TEXT = /\b(quota|rate ?limit|credits?|limit reached|usage limit|too many requests)\b/i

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
  /^\s*⚠\s*(?:API error\s*\(attempt\s+(\d+)\):\s*)?((?:RESOURCE_EXHAUSTED|PERMISSION_DENIED|TOS_VIOLATION|UNAUTHENTICATED|INVALID_ARGUMENT)\s*\(code\s+\d+\):[^\n]*)/i

/** The in-band notice agy prints when a stream is interrupted and retried. */
const IN_BAND_STREAM_INTERRUPTED =
  /^\s*⚠\s*The stream was interrupted\.\s*Please continue the task you were working on\.\s*$/i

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
  const status = /^UNAUTHENTICATED/i.test(detail)
    ? 'AUTH'
    : /^(?:RESOURCE_EXHAUSTED|PERMISSION_DENIED|TOS_VIOLATION)/i.test(detail)
      ? 'RATE_LIMIT'
      : 'PROVIDER_ERROR'
  return llmError(`Antigravity reported an API error: ${detail}`, status, status === 'RATE_LIMIT' ? { providerRetryAfterMs: 60_000 } : {})
}

/** Whether a chunk is agy's transient "stream interrupted" notice. */
export function isInBandStreamInterrupted(text) {
  return typeof text === 'string' && IN_BAND_STREAM_INTERRUPTED.test(text)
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
  if (LIMIT_TEXT.test(text)) {
    return llmError(
      `Antigravity reached this plan's limit. ${text}`,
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
