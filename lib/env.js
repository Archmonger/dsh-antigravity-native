/**
 * The child environment for the `agy` process and PATH lookup helpers.
 *
 * A turn is made by the user's own `agy` program. Everything the plugin
 * decides about that program is a setting passed at launch (flags or an
 * inline `--settings` document), never a request it rewrites.
 *
 * @module dsh-antigravity-agent/env
 */

import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

/** The Google endpoint `bili antigravity` routes through its local proxy. */
export const BILI_ANTIGRAVITY_UPSTREAM = 'https://daily-cloudcode-pa.googleapis.com'

/** Loopback hosts a wrapped child must never send through an HTTP proxy. */
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1']

/**
 * Normalize a bili proxy origin, rejecting paths, credentials and non-HTTP
 * schemes. Returns undefined for anything unusable.
 *
 * @param {unknown} raw
 * @returns {string | undefined}
 */
export function normalizeBiliOrigin(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

/** The per-user state directory bili writes `proxy-origin` into. */
function biliStateDir(env) {
  const home = typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : homedir()
  const base =
    typeof env.XDG_STATE_HOME === 'string' && env.XDG_STATE_HOME.length > 0
      ? env.XDG_STATE_HOME
      : join(home, '.local', 'state')
  return join(base, 'billion-context')
}

/**
 * Discover the local bili proxy origin, if this process is running under bili.
 *
 * `BILLION_CONTEXT_PROXY` is authoritative (the bili launcher sets it for its
 * clients). Otherwise bili's DSH native plugin sets `BILLION_CONTEXT_NATIVE`
 * and writes the live proxy origin to its state directory.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | undefined}
 */
export function detectBiliOrigin(env = process.env) {
  const fromEnv = normalizeBiliOrigin(env.BILLION_CONTEXT_PROXY)
  if (fromEnv !== undefined) return fromEnv
  if (!(typeof env.BILLION_CONTEXT_NATIVE === 'string' && env.BILLION_CONTEXT_NATIVE.length > 0)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(join(biliStateDir(env), 'proxy-origin'), 'utf8'))
    return normalizeBiliOrigin(typeof parsed === 'string' ? parsed : parsed?.origin)
  } catch {
    return undefined
  }
}

/**
 * Route an agy child through bili the same way `bili antigravity` does:
 * wrap its Google endpoint in the proxy's `/bili/` URL and mark loopback
 * hosts as no-proxy. An existing `CLOUD_CODE_URL` is treated as the user's
 * explicit routing and left alone.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string | undefined} origin
 * @returns {Record<string, string | undefined>}
 */
export function wrapBiliEnv(env, origin) {
  const normalized = normalizeBiliOrigin(origin)
  if (normalized === undefined) return env
  if (typeof env.CLOUD_CODE_URL === 'string' && env.CLOUD_CODE_URL.length > 0) return env
  env.CLOUD_CODE_URL = `${normalized}/bili/${BILI_ANTIGRAVITY_UPSTREAM}`
  env.BILLION_CONTEXT_PROXY = normalized
  const addLoopback = (key) => {
    const current = typeof env[key] === 'string' ? env[key] : ''
    const entries = current
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
    for (const host of LOOPBACK_HOSTS) {
      if (!entries.some((entry) => entry.toLowerCase() === host.toLowerCase())) entries.push(host)
    }
    env[key] = entries.join(',')
  }
  addLoopback('NO_PROXY')
  if (Object.hasOwn(env, 'no_proxy')) addLoopback('no_proxy')
  return env
}

/**
 * Environment variables this plugin sets or clears for the `agy` child.
 *
 * `DSH_ANTIGRAVITY_SOCKET` / `DSH_ANTIGRAVITY_TOKEN` tell the MCP bridge
 * script which per-session Unix socket to proxy to and authenticate with.
 * On stream-json these travel in agy's environment, which agy forwards to
 * every MCP server it spawns (documented residual risk); ACP passes them only
 * in the harness server's own `mcpServers` entry instead. `AGY_CLI_AUTO_COMPACT_OVERRIDE`
 * (when the plugin configures one) moves agy's auto-compaction threshold.
 * Everything else is inherited on purpose: the user may be signed in with a
 * Google account, an enterprise license or a proxy, and the plugin must not
 * second-guess that. When `billion-context` is active, the child is routed
 * through its local proxy so bili's wire-level context nudges and compression
 * reach agy's own model requests.
 *
 * @param {string | undefined} socketPath
 * @param {string | undefined} [autoCompactOverride]
 * @param {string | undefined} [token]
 * @param {{biliOrigin?: string}} [options]
 * @returns {Record<string, string | undefined>}
 */
export function childEnv(socketPath, autoCompactOverride, token, options = {}) {
  const env = { ...process.env }
  if (socketPath !== undefined) {
    env.DSH_ANTIGRAVITY_SOCKET = socketPath
    // The credential only means something alongside the socket; never hand a
    // stray token to a child that has no socket to use it against.
    if (token !== undefined) env.DSH_ANTIGRAVITY_TOKEN = token
  }
  if (autoCompactOverride !== undefined && autoCompactOverride.length > 0) {
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = autoCompactOverride
  }
  if (options?.biliOrigin !== undefined) wrapBiliEnv(env, options.biliOrigin)
  return env
}

/** True when `path` is an executable regular file. */
function executable(path) {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Find `command` on PATH, or accept an absolute/relative path as given.
 *
 * @param {string | undefined} command - binary name or path.
 * @param {Record<string, string | undefined>} [env] - environment whose PATH is searched.
 * @returns {string | undefined} absolute path of an executable, when found.
 */
export function which(command, env = process.env) {
  if (!command) return undefined
  if (command.includes('/') || command.includes('\\')) {
    return executable(command) ? command : undefined
  }
  const path = env.PATH ?? env.Path ?? ''
  for (const directory of path.split(delimiter)) {
    if (!directory) continue
    const candidate = join(directory, command)
    if (executable(candidate)) return candidate
  }
  return undefined
}
