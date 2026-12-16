/**
 * The global Antigravity MCP config entry.
 *
 * Antigravity's stream-json surface discovers MCP servers only from the
 * user's global `~/.gemini/config/mcp_config.json`; the ACP surface instead
 * receives `mcpServers` in `session/new`, so this module is only used for
 * stream-json. The plugin adds one entry while it is loaded and removes it
 * again on dispose, merging with whatever else the file contains instead of
 * restoring a stale byte-for-byte snapshot.
 *
 * A sidecar ledger records live owner tokens so one instance disposing does
 * not remove the entry while another DSH instance still uses it, and a dead
 * process's entry does not stay sticky forever.
 *
 * @module dsh-antigravity-native/mcp-config
 */

import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { which } from './env.js'
import { SERVER_NAME } from './tools.js'

/** Where Antigravity looks for global MCP servers by default. */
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
  if (typeof node === 'string' && node.length > 0) {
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

/** Structural equality for JSON values with object keys in any order. */
function same(a, b) {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) return a.length === b.length && a.every((value, index) => same(value, b[index]))
  const aKeys = Object.keys(a).filter((key) => a[key] !== undefined)
  const bKeys = Object.keys(b).filter((key) => b[key] !== undefined)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((key) => same(a[key], b[key]))
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Install and uninstall the harness entry.
 */
export class HarnessMcpConfig {
  constructor(path = CONFIG_PATH) {
    this.path = path
    this.lockPath = `${path}.dsh-antigravity-native.lock`
    this.mutexPath = `${this.lockPath}.mutex`
    this.installed = false
    this.created = false
    this.hadMcpServers = false
    this.token = `${process.pid}:${randomUUID()}`
    /** Last non-fatal read/parse problem, if any. */
    this.error = undefined
  }

  #read(path = this.path) {
    try {
      return { kind: 'ok', text: readFileSync(path, 'utf8') }
    } catch (error) {
      if (error?.code === 'ENOENT') return { kind: 'missing' }
      return { kind: 'unreadable', error }
    }
  }

  #parse(result) {
    if (result.kind === 'missing') return { config: {} }
    if (result.kind === 'unreadable') {
      this.error = `cannot read ${this.path}: ${result.error?.message ?? result.error}`
      return undefined
    }
    try {
      const parsed = JSON.parse(result.text)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.error = `${this.path} does not contain a JSON object`
        return undefined
      }
      const servers = parsed.mcpServers
      if (servers !== undefined && (servers === null || typeof servers !== 'object' || Array.isArray(servers))) {
        this.error = `${this.path} has a non-object mcpServers value`
        return undefined
      }
      return { config: parsed }
    } catch (error) {
      this.error = `cannot parse ${this.path}: ${error?.message ?? error}`
      return undefined
    }
  }

  #write(text) {
    mkdirSync(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${process.pid}.tmp`
    writeFileSync(temporary, text)
    renameSync(temporary, this.path)
  }

  #readOwners() {
    const result = this.#read(this.lockPath)
    if (result.kind !== 'ok') return []
    try {
      const parsed = JSON.parse(result.text)
      if (!Array.isArray(parsed)) return []
      return parsed.filter((owner) => owner !== null && typeof owner === 'object' && typeof owner.id === 'string' && alive(owner.pid))
    } catch {
      return []
    }
  }

  #writeOwners(owners) {
    if (owners.length === 0) {
      try {
        unlinkSync(this.lockPath)
      } catch {
        // Nothing to clean up.
      }
      return
    }
    mkdirSync(dirname(this.lockPath), { recursive: true })
    const temporary = `${this.lockPath}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(owners))
    renameSync(temporary, this.lockPath)
  }

  #entry() {
    return harnessEntry()
  }

  /** Serialize read-modify-write cycles across plugin instances/processes. */
  #withLock(fn) {
    mkdirSync(dirname(this.mutexPath), { recursive: true })
    const wait = new Int32Array(new SharedArrayBuffer(4))
    const deadline = Date.now() + 5000
    let acquired = false
    while (!acquired) {
      try {
        writeFileSync(this.mutexPath, String(process.pid), { flag: 'wx' })
        acquired = true
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        try {
          if (Date.now() - statSync(this.mutexPath).mtimeMs > 10_000) unlinkSync(this.mutexPath)
        } catch {
          // The holder released or the path changed; try again.
        }
        if (Date.now() > deadline) throw new Error(`timed out waiting for the MCP config lock (${this.mutexPath})`)
        Atomics.wait(wait, 0, 0, 10)
      }
    }
    try {
      return fn()
    } finally {
      try {
        unlinkSync(this.mutexPath)
      } catch {
        // Another holder already released it.
      }
    }
  }

  /**
   * Add the harness entry, preserving every other server and unrelated keys.
   * Returns true when the entry is present; false when the existing file
   * cannot be safely merged and was left untouched.
   */
  install() {
    if (this.installed) return true
    try {
      return this.#withLock(() => {
        this.error = undefined
        const read = this.#read()
        const parsed = this.#parse(read)
        if (parsed === undefined) return false
        const { config } = parsed
        this.created = read.kind === 'missing'
        this.hadMcpServers = config.mcpServers !== undefined
        const servers = { ...(config.mcpServers ?? {}) }
        const entry = this.#entry()
        const changed = !same(servers[SERVER_NAME], entry)
        servers[SERVER_NAME] = entry
        if (changed) this.#write(JSON.stringify({ ...config, mcpServers: servers }, null, 2))
        const owners = this.#readOwners().filter((owner) => owner.id !== this.token)
        owners.push({ id: this.token, pid: process.pid })
        this.#writeOwners(owners)
        this.installed = true
        return true
      })
    } catch (error) {
      this.error = `cannot update ${this.path}: ${error?.message ?? error}`
      return false
    }
  }

  /**
   * Remove only the entry this plugin owns, unless another live instance still
   * needs it. Unrelated servers and edits made by other processes survive.
   */
  uninstall() {
    if (!this.installed) return
    this.installed = false
    try {
      this.#withLock(() => {
        this.error = undefined
        const owners = this.#readOwners().filter((owner) => owner.id !== this.token)
        this.#writeOwners(owners)
        if (owners.length > 0) return
        const result = this.#read()
        if (result.kind === 'missing' || result.kind !== 'ok') return
        let parsed
        try {
          parsed = JSON.parse(result.text)
        } catch {
          return
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
        const servers = parsed.mcpServers
        if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) return
        // Do not delete an entry another person or tool replaced with a custom
        // command; only remove the shape this plugin wrote.
        if (!same(servers[SERVER_NAME], this.#entry())) return
        const restServers = { ...servers }
        delete restServers[SERVER_NAME]
        const rest = { ...parsed }
        if (Object.keys(restServers).length === 0) {
          if (this.hadMcpServers && !this.created) rest.mcpServers = {}
          else delete rest.mcpServers
        } else rest.mcpServers = restServers
        if (Object.keys(rest).length === 0 && this.created) unlinkSync(this.path)
        else this.#write(JSON.stringify(rest, null, 2))
      })
    } catch {
      // Dispose must not throw into the host.
    }
  }

  /**
   * Remove a stale harness entry left by an older plugin version on a
   * transport that no longer uses the global config (ACP registers the bridge
   * per session). An entry with any live owner is left alone, and a custom
   * entry someone else wrote is never touched.
   */
  removeStale() {
    try {
      return this.#withLock(() => {
        if (this.#readOwners().length > 0) return false
        const parsed = this.#parse(this.#read())
        if (parsed === undefined) return false
        const { config } = parsed
        const servers = config.mcpServers
        if (servers === undefined || !same(servers[SERVER_NAME], this.#entry())) return false
        const restServers = { ...servers }
        delete restServers[SERVER_NAME]
        const rest = { ...config }
        if (Object.keys(restServers).length === 0) delete rest.mcpServers
        else rest.mcpServers = restServers
        if (Object.keys(rest).length === 0) unlinkSync(this.path)
        else this.#write(JSON.stringify(rest, null, 2))
        return true
      })
    } catch {
      return false
    }
  }
}
