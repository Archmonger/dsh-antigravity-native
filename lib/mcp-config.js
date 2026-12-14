/**
 * The global Antigravity MCP config entry.
 *
 * Antigravity discovers MCP servers from configuration files; there is no
 * per-launch `--mcp-config` flag. The plugin therefore adds one entry to the
 * user's global `~/.gemini/config/mcp_config.json` while it is loaded and
 * removes it again on dispose, merging with whatever else the file already
 * contains. The entry points at {@link bridge.mjs}, which reads the per-session
 * socket path from the environment Antigravity forwards to the servers it
 * spawns.
 *
 * The file is written atomically and merged on every write, so a concurrent
 * DSH instance (desktop plus a headless profile) does not lose entries.
 *
 * @module dsh-antigravity-agent/mcp-config
 */

import { readFileSync, renameSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { which } from './env.js'
import { SERVER_NAME } from './tools.js'

/** Where Antigravity looks for global MCP servers. */
export const CONFIG_PATH = join(homedir(), '.gemini', 'config', 'mcp_config.json')

/** Absolute path of the bridge script this package ships. */
export const BRIDGE_PATH = join(dirname(fileURLToPath(import.meta.url)), 'bridge.mjs')

/**
 * The config entry written for the harness server.
 *
 * No `tools` map: with the eager list unknown at install time the server is
 * configured lazily, which is Antigravity's default, and the turn parser
 * handles both the dispatcher and native surfaces. `timeoutSeconds: -1`
 * disables the per-call timeout, which must not fire while a harness tool
 * runs inside DSH for minutes.
 */
export function harnessEntry(node = which('node')) {
  if (node !== undefined) {
    return { command: node, args: [BRIDGE_PATH], timeoutSeconds: -1 }
  }
  // DSH desktop runs inside Electron; that binary can act as plain node.
  return {
    command: process.execPath,
    args: [BRIDGE_PATH],
    timeoutSeconds: -1,
    env: { ELECTRON_RUN_AS_NODE: '1' },
  }
}

/**
 * Install and uninstall the harness entry.
 *
 * The previous file content is kept in memory so dispose restores the file
 * byte-for-byte, including the case where the file did not exist before.
 */
export class HarnessMcpConfig {
  constructor(path = CONFIG_PATH) {
    this.path = path
    /** @type {string | undefined} previous file content, undefined when it did not exist. */
    this.previous = undefined
    this.installed = false
  }

  #read() {
    try {
      return readFileSync(this.path, 'utf8')
    } catch {
      return undefined
    }
  }

  #write(text) {
    mkdirSync(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${process.pid}.tmp`
    writeFileSync(temporary, text)
    renameSync(temporary, this.path)
  }

  /** Add the harness entry, preserving every other server. */
  install() {
    if (this.installed) return
    const previous = this.#read()
    let config = {}
    if (previous !== undefined) {
      try {
        const parsed = JSON.parse(previous)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed
      } catch {
        // A file we cannot parse is not ours to repair silently; leave it be.
        return
      }
    }
    const servers =
      config.mcpServers !== null && typeof config.mcpServers === 'object' && !Array.isArray(config.mcpServers)
        ? config.mcpServers
        : {}
    const entry = harnessEntry()
    if (JSON.stringify(servers[SERVER_NAME]) === JSON.stringify(entry)) {
      // Already installed by this or a sibling instance with the same shape.
      this.previous = previous
      this.installed = true
      return
    }
    this.previous = previous
    this.#write(JSON.stringify({ ...config, mcpServers: { ...servers, [SERVER_NAME]: entry } }, null, 2))
    this.installed = true
  }

  /** Remove the harness entry again, restoring the file to its previous state. */
  uninstall() {
    if (!this.installed) return
    this.installed = false
    try {
      if (this.previous === undefined) {
        // We created the file (or it was unreadable); remove only what we made.
        const current = this.#read()
        if (current === undefined) return
        const parsed = JSON.parse(current)
        if (parsed?.mcpServers?.[SERVER_NAME] !== undefined) {
          const servers = { ...parsed.mcpServers }
          delete servers[SERVER_NAME]
          const rest = { ...parsed }
          if (Object.keys(servers).length === 0) delete rest.mcpServers
          else rest.mcpServers = servers
          if (Object.keys(rest).length === 0) unlinkSync(this.path)
          else this.#write(JSON.stringify(rest, null, 2))
        }
        return
      }
      if (this.previous.length > 0) this.#write(this.previous)
      else unlinkSync(this.path)
    } catch {
      // Dispose must not throw into the host.
    }
    this.previous = undefined
  }
}