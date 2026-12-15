/**
 * The child environment for the `agy` process and PATH lookup helpers.
 *
 * A turn is made by the user's own `agy` program. Everything the plugin
 * decides about that program is a setting passed at launch (flags or an
 * inline `--settings` document), never a request it rewrites.
 *
 * @module dsh-antigravity-agent/env
 */

import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/**
 * Environment variables this plugin sets or clears for the `agy` child.
 *
 * `DSH_ANTIGRAVITY_SOCKET` tells the MCP bridge script which per-session
 * Unix socket to proxy to; agy forwards its environment to the stdio MCP
 * servers it spawns. `AGY_CLI_AUTO_COMPACT_OVERRIDE` (when the plugin
 * configures one) moves agy's auto-compaction threshold. Everything else is
 * inherited on purpose: the user may be signed in with a Google account, an
 * enterprise license or a proxy, and the plugin must not second-guess that.
 */
export function childEnv(socketPath, autoCompactOverride) {
  const env = { ...process.env }
  if (socketPath !== undefined) env.DSH_ANTIGRAVITY_SOCKET = socketPath
  if (autoCompactOverride !== undefined && autoCompactOverride.length > 0) {
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = autoCompactOverride
  }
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