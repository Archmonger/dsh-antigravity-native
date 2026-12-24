/**
 * The child environment for the `agy` process and PATH lookup helpers.
 *
 * A turn is made by the user's own `agy` program. Everything the plugin
 * decides about that program is a setting passed at launch (flags or an
 * inline `--settings` document), never a request it rewrites.
 *
 * @module dsh-antigravity-native/env
 */

import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/**
 * Ambient credentials that can override the CLI's signed-in Google account.
 *
 * They are stripped by default so `agy` keeps using the account the user
 * signed in with instead of a stray API key from an unrelated shell. Set
 * `keepAuthEnv: true` in the plugin config to inherit them deliberately.
 */
export const STRIPPED_AUTH_ENV_KEYS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'DSH_AGY_LOCAL_KEY']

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
 * second-guess that.
 *
 * @param {string | undefined} socketPath
 * @param {string | undefined} [autoCompactOverride]
 * @param {string | undefined} [token]
 * @param {{sanitizeAuth?: boolean, hostFetchUrl?: string, directModel?: boolean}} [options]
 * @returns {Record<string, string | undefined>}
 */
export function childEnv(socketPath, autoCompactOverride, token, options = {}) {
  const env = { ...process.env }
  if (options.sanitizeAuth !== false) {
    for (const key of STRIPPED_AUTH_ENV_KEYS) delete env[key]
  }
  if (options.directModel === true) {
    // The wire-mode core must talk to Google directly; the outer DSH adapter
    // owns the loopback OpenAI route that host middleware intercepts.
    delete env.CLOUD_CODE_URL
  }
  if (typeof options.hostFetchUrl === 'string' && options.hostFetchUrl.length > 0) {
    // Point the agent at a loopback forwarder that performs the real request
    // through the host's fetch. This is a plain endpoint override, so any
    // host-level fetch interception (compression, logging, routing) applies.
    env.CLOUD_CODE_URL = options.hostFetchUrl
    const existing = (env.NO_PROXY ?? env.no_proxy ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
    for (const host of ['127.0.0.1', 'localhost', '::1']) {
      if (!existing.includes(host)) existing.push(host)
    }
    const noProxy = existing.join(',')
    env.NO_PROXY = noProxy
    env.no_proxy = noProxy
  }
  if (socketPath !== undefined) {
    env.DSH_ANTIGRAVITY_SOCKET = socketPath
    // The credential only means something alongside the socket; never hand a
    // stray token to a child that has no socket to use it against.
    if (token !== undefined) env.DSH_ANTIGRAVITY_TOKEN = token
  }
  if (autoCompactOverride !== undefined && autoCompactOverride.length > 0) {
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = autoCompactOverride
  }
  // Same pins as the t3code launch: no mid-session self-update, sign-in kept in the profile files.
  env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
  env.AGY_ACP_FORCE_FILE_STORAGE = '1'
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
