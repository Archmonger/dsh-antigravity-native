/**
 * Reasoning-effort ordering and clamping.
 *
 * Antigravity models do not all offer the full effort vocabulary: Carbon has
 * no `xhigh` variant, for example. Picking the nearest offered level below
 * the requested one keeps a harness selection from turning into a protocol
 * error.
 *
 * @module dsh-antigravity-native/effort
 */

/** Canonical effort order from least to most. */
export const EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * Clamp `requested` to an offered effort level.
 *
 * @param {readonly string[] | undefined} offered
 * @param {string | undefined} requested
 * @returns {string | undefined}
 */
export function clampEffort(offered, requested) {
  if (requested === undefined || requested === null) return undefined
  const levels = []
  for (const level of offered ?? []) {
    if (EFFORT_ORDER.includes(level) && !levels.includes(level)) levels.push(level)
  }
  if (levels.length === 0) return requested
  if (levels.includes(requested)) return requested
  levels.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b))
  const wanted = EFFORT_ORDER.indexOf(requested)
  if (wanted === -1) return levels[0]
  const lower = levels.filter((level) => EFFORT_ORDER.indexOf(level) <= wanted)
  return lower.length > 0 ? lower[lower.length - 1] : levels[0]
}
