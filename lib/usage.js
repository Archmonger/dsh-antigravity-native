/**
 * Live usage reader for Google Antigravity (`agy usage --json`).
 *
 * Calls the user's own `agy` executable in a short-lived non-interactive
 * command, converts `remaining_fraction` into used percentages, caches the
 * latest snapshot, and serves it over a same-origin JSON route for the
 * composer dock meter and host plugins (such as dsh-usage-guard and
 * dsh-cross-provider-subagents).
 *
 * @module dsh-antigravity-native/usage
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const USAGE_ROUTE = '/antigravity-usage.json'
const DEFAULT_MIN_INTERVAL_MS = 30_000
const DEFAULT_TIMEOUT_MS = 15_000
const GEMINI_GROUP = 'Gemini Models'

function clampPercentFromRemaining(remaining) {
  const n = typeof remaining === 'number' ? remaining : Number(remaining)
  if (!Number.isFinite(n)) return undefined
  const clamped = Math.min(1, Math.max(0, n))
  return Math.round((1 - clamped) * 1000) / 10
}

function normalizeBucket(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const percent = clampPercentFromRemaining(raw.remaining_fraction)
  if (percent === undefined) return undefined
  const remainingFraction = Math.min(1, Math.max(0, Number(raw.remaining_fraction)))
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    name: typeof raw.name === 'string' ? raw.name : '',
    window: typeof raw.window === 'string' ? raw.window : '',
    percent,
    remainingFraction,
    resetsAt: typeof raw.reset_time === 'string' && raw.reset_time.length > 0 ? raw.reset_time : null,
  }
}

/**
 * Parse `agy usage --json` output into a normalized snapshot.
 *
 * @param {string | object} input - stdout string or parsed JSON object.
 * @returns {object} normalized snapshot (`ok: true` with `windows` & `groups`, or `ok: false`).
 */
export function parseAgyUsage(input) {
  let payload = input
  if (typeof input === 'string') {
    try {
      payload = JSON.parse(input)
    } catch {
      return { ok: false, code: 'unexpected_payload', message: 'Could not parse agy usage JSON.' }
    }
  }
  if (payload === null || typeof payload !== 'object') {
    return { ok: false, code: 'unexpected_payload', message: 'Unexpected agy usage response.' }
  }
  if (payload.status !== 'SUCCESS') {
    return { ok: false, code: 'cli_error', message: `agy usage returned status ${String(payload.status ?? 'unknown')}.` }
  }
  const rawGroups = payload.command?.data?.groups
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    return { ok: false, code: 'unexpected_payload', message: 'agy usage returned no quota groups.' }
  }
  const groups = []
  for (const rawGroup of rawGroups) {
    if (rawGroup === null || typeof rawGroup !== 'object') continue
    const buckets = (Array.isArray(rawGroup.buckets) ? rawGroup.buckets : [])
      .map(normalizeBucket)
      .filter((bucket) => bucket !== undefined)
    if (buckets.length === 0) continue
    groups.push({
      name: typeof rawGroup.name === 'string' ? rawGroup.name : '',
      ...(typeof rawGroup.description === 'string' ? { description: rawGroup.description } : {}),
      buckets,
    })
  }
  if (groups.length === 0) {
    return { ok: false, code: 'unexpected_payload', message: 'agy usage returned no quota buckets.' }
  }
  const primaryGroup =
    groups.find((group) => group.name === GEMINI_GROUP) ??
    groups.find((group) => /gemini/i.test(group.name)) ??
    groups[0]
  const windows = {}
  const fiveHour = primaryGroup.buckets.find((b) => b.window === '5h' || /5h/i.test(b.id))
  const weekly = primaryGroup.buckets.find((b) => b.window === 'weekly' || /weekly/i.test(b.id))
  if (fiveHour !== undefined) windows.fiveHour = fiveHour
  if (weekly !== undefined) windows.weekly = weekly
  return {
    ok: true,
    primaryGroup: primaryGroup.name,
    windows,
    groups,
    source: 'agy-cli',
  }
}

async function defaultRun(exe, args, { env, cwd, timeoutMs }) {
  const { stdout } = await execFileAsync(exe, args, {
    env,
    cwd,
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  })
  return stdout
}

/**
 * Cached, inflight-deduplicated reader for `agy usage --json`.
 *
 * @param {{executable: () => string, env?: () => Record<string, string | undefined>, cwd?: () => string, minIntervalMs?: number, timeoutMs?: number, now?: () => number, run?: typeof defaultRun}} options
 */
export function createUsageReader({
  executable,
  env,
  cwd,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
  run = defaultRun,
}) {
  let snapshot = { ok: false, code: 'pending', message: 'Usage has not been fetched yet.', fetchedAtMs: 0, source: 'agy-cli' }
  let inflight

  async function refresh() {
    const startedAt = now()
    try {
      const exe = executable()
      const stdout = await run(exe, ['usage', '--json'], {
        env: env ? env() : undefined,
        cwd: cwd ? cwd() : undefined,
        timeoutMs,
      })
      const parsed = parseAgyUsage(stdout)
      snapshot = { ...parsed, fetchedAtMs: startedAt, source: 'agy-cli' }
    } catch (error) {
      snapshot = {
        ok: false,
        code: error?.code === 'ANTIGRAVITY_MISSING' ? 'not_installed' : 'cli_error',
        message: error instanceof Error ? error.message : String(error),
        fetchedAtMs: startedAt,
        source: 'agy-cli',
      }
    }
    return snapshot
  }

  async function ensureFresh(force = false) {
    const age = now() - snapshot.fetchedAtMs
    if (!force && snapshot.fetchedAtMs > 0 && age >= 0 && age < minIntervalMs) return snapshot
    if (inflight === undefined) {
      inflight = refresh().finally(() => {
        inflight = undefined
      })
    }
    await inflight
    return snapshot
  }

  return {
    get: () => snapshot,
    ensureFresh,
  }
}

/**
 * Register the same-origin JSON route on the DSH webServer.
 *
 * @param {any} ctx - owning plugin context.
 * @param {{get: () => object, ensureFresh: (force?: boolean) => Promise<object>}} reader
 * @param {string} [provider]
 */
export function registerUsageRoute(ctx, reader, provider = 'antigravity-native') {
  let registered = false
  const mount = (hostCtx) => {
    if (registered) return
    const server = hostCtx?.get?.('webServer')
    if (!server || typeof server.register !== 'function') return
    registered = true
    hostCtx.effect(() =>
      server.register({
        kind: 'exact',
        path: USAGE_ROUTE,
        handler: async (req, res) => {
          const method = req?.method ?? 'GET'
          if (method !== 'GET' && method !== 'HEAD') {
            res.statusCode = 405
            res.setHeader('allow', 'GET, HEAD')
            res.end()
            return
          }
          const force = /(?:^|[?&])refresh=1(?:&|$)/.test(req?.url ?? '')
          const snapshot = await reader.ensureFresh(force)
          const body = JSON.stringify({ now: Date.now(), provider, snapshot })
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.setHeader('content-length', Buffer.byteLength(body))
          if (method === 'HEAD') res.end()
          else res.end(body)
        },
      }),
    )
    hostCtx.effect(() => {
      void reader.ensureFresh(false)
    })
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => mount(webCtx))
    mount(ctx)
  } else {
    mount(ctx)
  }
}
