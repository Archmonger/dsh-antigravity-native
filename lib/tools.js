/**
 * The names and the call registry shared by the Antigravity turn and the
 * in-process MCP server that serves harness tools to it.
 *
 * Antigravity's built-in tools are denied by launch permissions, so this MCP
 * server is the only thing the child can call. Two tool surfaces are
 * possible depending on how the server entry is configured:
 *
 * - **eager**: Antigravity registers every listed tool natively as
 *   `mcp_<server>_<tool>` and the model calls that name directly;
 * - **lazy**: the model calls Antigravity's built-in dispatcher (reported as
 *   `call_mcp_tool`) and the real tool name travels in its arguments.
 *
 * Both shapes are parsed here, because which one a given build uses is a
 * spike item, not a fact we may hardcode.
 *
 * @module dsh-antigravity-agent/tools
 */

import { createHash } from 'node:crypto'

/** Server name as it appears in the MCP config entry. */
export const SERVER_NAME = 'dsh-harness'
/** Eager native declaration prefix: `mcp_<serverName>_<toolName>`. */
export const PREFIX = `mcp_${SERVER_NAME}_`
/** The dispatcher Antigravity routes lazy MCP calls through. */
export const CALL_TOOL_NAME = 'call_mcp_tool'

/**
 * The MCP-visible name of a harness tool.
 *
 * @param {string} name - harness tool name.
 * @returns {string} a name that fits MCP's 64-character limit and charset.
 */
export function shortName(name) {
  const limit = 64 - PREFIX.length
  if (name.length <= limit && /^[a-zA-Z0-9_-]+$/.test(name)) return name
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 10)
  return `${name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, limit - 11)}_${digest}`
}

/**
 * Map a tool name as Antigravity reported it back to the harness name.
 *
 * Handles the eager native name, the bare harness name (some builds resolve
 * an alias and still carry it in the message), and the lazy dispatcher, whose
 * arguments name the real tool.
 *
 * @param {string} reported - the `tool_info.name` Antigravity emitted.
 * @param {object | undefined} parameters - the `tool_info.parameters`, when present.
 * @param {readonly {name: string}[]} tools - the harness tool surface.
 * @returns {string | undefined} the harness tool name, or undefined when the
 *   call is not one of ours (a built-in or an unknown tool).
 */
export function harnessNameOf(reported, parameters, tools) {
  for (const tool of tools) {
    const short = shortName(tool.name)
    if (reported === PREFIX + short || reported === `mcp__${SERVER_NAME}__${short}`) return tool.name
    if (reported === tool.name) return tool.name
  }
  if (reported === CALL_TOOL_NAME && parameters !== undefined && parameters !== null) {
    // The real agy 1.5.30 dispatcher sends capitalized parameter keys
    // (ServerName/ToolName/Arguments); older builds use camelCase. A call
    // aimed at a different MCP server is never one of ours.
    const server = parameters.ServerName ?? parameters.serverName ?? parameters.server
    if (typeof server === 'string' && server !== SERVER_NAME) return undefined
    const candidate =
      parameters.ToolName ?? parameters.toolName ?? parameters.tool_name ?? parameters.name ?? parameters.tool
    if (typeof candidate === 'string') {
      for (const tool of tools) if (tool.name === candidate) return tool.name
      const short = shortName(candidate)
      for (const tool of tools) if (shortName(tool.name) === short) return tool.name
    }
  }
  return undefined
}

/**
 * The arguments a harness tool should receive from a `tool_info`.
 *
 * Eager and bare calls carry the tool's own arguments directly. The lazy
 * dispatcher wraps them: agy 1.5.30 nests them under a capitalized
 * `Arguments` key (older builds use `arguments` or `args`, possibly as a JSON
 * string). Emitting the wrapper instead of its content makes every tool call
 * fail with missing arguments.
 *
 * @param {string} reported - the `tool_info.name` Antigravity emitted.
 * @param {object | undefined} parameters - the `tool_info.parameters`.
 * @returns {object | undefined} the tool's arguments, or undefined when the
 *   dispatcher carried none that could be read.
 */
export function harnessArgumentsOf(reported, parameters) {
  if (reported === CALL_TOOL_NAME && parameters !== undefined && parameters !== null) {
    const inner = parameters.Arguments ?? parameters.arguments ?? parameters.args
    if (typeof inner === 'string') {
      try {
        return JSON.parse(inner)
      } catch {
        return undefined
      }
    }
    return inner ?? {}
  }
  return parameters
}

/**
 * Tool calls Antigravity made whose results the harness has not produced yet.
 *
 * Unlike the Claude design there is no pre-dispatch hook carrying the child's
 * own call id: the stream event and the MCP request are two independent
 * channels, and either may arrive first. Delivery and waiting are therefore
 * decoupled by {@link expect} and {@link call}, keyed on the tool name with
 * first-in-first-out ordering per tool; the harness side resolves by the id
 * {@link expect} was given.
 */
export class PendingTools {
  constructor() {
    /** @type {Map<string, {name: string, result: PromiseWithResolvers<any>}>} */
    this.byId = new Map()
    /** @type {Map<string, string[]>} announced-but-not-yet-claimed ids, per tool. */
    this.queues = new Map()
    /** @type {Map<string, PromiseWithResolvers<string>[]>} calls that arrived before their announcement. */
    this.waiters = new Map()
  }

  /** Announce a call the harness is about to be asked to run. */
  expect(id, name) {
    const known = this.byId.get(id)
    if (known !== undefined) {
      if (known.name !== name) throw new Error(`mismatched Antigravity tool call ${id}`)
      return
    }
    this.byId.set(id, { name, result: Promise.withResolvers() })
    const queue = this.queues.get(name) ?? []
    queue.push(id)
    this.queues.set(name, queue)
    // A `tools/call` may have arrived before this announcement; hand it the id.
    const waiting = this.waiters.get(name)
    if (waiting !== undefined && waiting.length > 0) waiting.shift().resolve(id)
  }

  /**
   * Wait for the harness's answer. Called from inside the MCP handler, so this
   * promise is what keeps the Antigravity turn parked.
   *
   * @param {string} name - harness tool name.
   * @returns {Promise<{content: object[], isError?: boolean}>} MCP result.
   */
  async call(name) {
    const queue = this.queues.get(name)
    let id = queue !== undefined && queue.length > 0 ? queue.shift() : undefined
    if (id === undefined) {
      // The MCP request beat the stream event. Wait for the announcement, but
      // not forever: with MCP timeouts disabled a stuck handler would park the
      // child with no way out.
      const waited = Promise.withResolvers()
      const waiters = this.waiters.get(name) ?? []
      waiters.push(waited)
      this.waiters.set(name, waiters)
      const timeout = setTimeout(() => {
        waited.resolve(undefined)
      }, 30_000)
      timeout.unref?.()
      id = await waited.promise
      clearTimeout(timeout)
      if (id === undefined) {
        return { content: [{ type: 'text', text: `Tool "${name}" was never announced by the agent; ignoring the call.` }], isError: true }
      }
    }
    const call = this.byId.get(id)
    if (call === undefined) throw new Error(`no announced Antigravity tool call ${id}`)
    const result = await call.result.promise
    this.byId.delete(id)
    return result
  }

  /** Hand one result back to the waiting handler. */
  resolve(id, result) {
    const call = this.byId.get(id)
    if (call === undefined) throw new Error(`no waiting Antigravity tool call ${id}`)
    call.result.resolve(result)
  }

  /** Answer every parked handler, then forget everything. */
  clear() {
    for (const call of this.byId.values()) {
      call.result.resolve({ content: [{ type: 'text', text: 'Cancelled by the user.' }], isError: true })
    }
    this.byId.clear()
    this.queues.clear()
    for (const waiters of this.waiters.values()) {
      for (const waiter of waiters) waiter.resolve(undefined)
    }
    this.waiters.clear()
  }

  /** Whether anything is waiting for the harness. */
  get busy() {
    return this.byId.size > 0 || [...this.waiters.values()].some((list) => list.length > 0)
  }
}

/**
 * Convert one harness tool result into MCP content.
 *
 * @param {{content: object[], isError?: boolean}} result - collected DSH result.
 * @param {(attachment: any) => Promise<{mediaType: string, data: Uint8Array} | undefined>} [readImage]
 *        resolves image bytes for MCP's image content.
 * @returns {Promise<{content: object[], isError?: boolean}>} MCP call result.
 */
export async function mcpResult(result, readImage) {
  const content = []
  for (const block of result.content ?? []) {
    if (block.type === 'text') {
      content.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image' && readImage !== undefined) {
      const image = await readImage(block.attachment)
      if (image !== undefined) {
        content.push({
          type: 'image',
          data: Buffer.from(image.data).toString('base64'),
          mimeType: image.mediaType,
        })
        continue
      }
    }
    content.push({ type: 'text', text: '[image result]' })
  }
  if (content.length === 0) content.push({ type: 'text', text: '(no output)' })
  return { content, ...(result.isError === true ? { isError: true } : {}) }
}
