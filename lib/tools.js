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
 * @module dsh-antigravity-native/tools
 */

import { createHash } from 'node:crypto'
import { canonical, offloadedImagePlaceholder } from './history.js'
import { withResolvers } from './util.js'

/** Server name as it appears in the MCP config entry. */
export const SERVER_NAME = 'dsh-harness'
/** Eager native declaration prefix: `mcp_<serverName>_<toolName>`. */
export const PREFIX = `mcp_${SERVER_NAME}_`
/**
 * agy gives each connected MCP server an instance suffix before building the
 * native tool name (`mcp_dsh-harness_<8 hex>_<toolName>`). Reserve room for
 * `_<8 hex>_` so the name agy builds still fits its 64-character limit.
 */
const INSTANCE_SUFFIX_LENGTH = 9
/** The dispatcher Antigravity routes lazy MCP calls through. */
export const CALL_TOOL_NAME = 'call_mcp_tool'

/**
 * DSH core tools whose Antigravity-native built-in equivalents handle the work
 * directly (shell, file I/O, search, image reading). In `bridgeTools: 'plugins'`
 * mode these are withheld from the MCP bridge so Gemini uses its trained native
 * tools instead of duplicate DSH wrappers, while non-overlapping plugin tools
 * (e.g. `cu_*`, `rw_*`, `notion_*`) and DSH-owned control surfaces (`subagent`,
 * `*_goal`, `ask_user_question`, `schedule_*`, `skill`, `present`) stay bridged.
 */
export const DSH_OVERLAPPING_TOOLS = Object.freeze([
  'bash',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'read_image',
  'working_directory',
])

/**
 * Filter harness tool schemas for the MCP bridge.
 *
 * - `bridgeTools: false` bridges nothing.
 * - `bridgeTools: 'plugins'` suppresses {@link DSH_OVERLAPPING_TOOLS} (or an
 *   explicit `coreTools` override) while keeping `bridgeToolNames` exceptions
 *   and every other tool.
 * - Any other value (`true`, `'all'`, unset) bridges every schema.
 *
 * @param {readonly any[] | undefined} tools
 * @param {{bridgeTools?: boolean | string, coreTools?: readonly string[], bridgeToolNames?: readonly string[]}} [settings]
 * @returns {any[]}
 */
export function selectBridgeTools(tools, settings = {}) {
  const all = Array.isArray(tools) ? tools : []
  if (settings.bridgeTools === false) return []
  if (settings.bridgeTools !== 'plugins') return all
  const core = new Set(Array.isArray(settings.coreTools) ? settings.coreTools : DSH_OVERLAPPING_TOOLS)
  const always = new Set(Array.isArray(settings.bridgeToolNames) ? settings.bridgeToolNames : [])
  return all.filter((tool) => typeof tool?.name === 'string' && (!core.has(tool.name) || always.has(tool.name)))
}

/**
 * Stable fingerprint of the harness tool surface advertised to agy.
 *
 * A live ACP session keeps the tool catalog it registered at `session/new`,
 * so a changed tool list, description or schema must retire the process and
 * resume the conversation with the new surface. Sort by name so harmless
 * ordering changes do not force a relaunch.
 *
 * @param {readonly any[] | undefined} tools
 * @returns {string} 24-hex-character sha256 of the normalized tool surface.
 */
export function toolsFingerprint(tools) {
  const entries = (Array.isArray(tools) ? tools : [])
    .filter((tool) => typeof tool?.name === 'string' && tool.name.length > 0)
    .map((tool) => ({
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      parameters: tool.parameters ?? null,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return createHash('sha256').update(canonical(entries)).digest('hex').slice(0, 24)
}

/**
 * Antigravity's own built-in tool ids. A bare harness tool name equal to one
 * of these must not be mistaken for the built-in: only an explicitly
 * server-prefixed name (or the lazy dispatcher) is evidence of an MCP call.
 */
const AGY_BUILTIN_TOOLS = new Set([
  'call_mcp_tool',
  'run_command',
  'read_file',
  'write_file',
  'edit_file',
  'view_file',
  'write_to_file',
  'read_url',
  'execute_url',
  'finish',
  'wait',
  'list_dir',
  'list_files',
  'find_by_name',
  'grep_search',
  'search_files',
  'view_image',
  'run_terminal_cmd',
])

/**
 * The MCP-visible name of a harness tool.
 *
 * @param {string} name - harness tool name.
 * @returns {string} a name that fits MCP's 64-character limit and charset.
 */
export function shortName(name) {
  const limit = 64 - PREFIX.length - INSTANCE_SUFFIX_LENGTH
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
    if (typeof reported === 'string') {
      if (reported === PREFIX + short || reported === `mcp__${SERVER_NAME}__${short}`) return tool.name
      if (reported.startsWith(PREFIX)) {
        const rest = reported.slice(PREFIX.length)
        // agy inserts an 8-hex instance id between the server name and the
        // tool name. Match the suffix so eager native calls still resolve.
        if (/^[0-9a-f]{8}_/.test(rest) && rest.slice(9) === short) return tool.name
      }
    }
    // A bare name is only accepted for names that cannot be an Antigravity
    // built-in or another MCP server's native name. The prefixed forms above
    // cover genuine harness calls that happen to share a built-in's name.
    if (typeof reported === 'string' && !AGY_BUILTIN_TOOLS.has(reported) && reported === tool.name) return tool.name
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
 * Fields agy adds to a tool call only for its own UI and strips again before
 * invoking the MCP server. They are not part of the harness tool's schema, so
 * they must not be forwarded to the harness and must not break argument
 * matching between the tool-call event and the MCP request.
 */
const AGY_META_ARGS = ['toolSummary', 'toolAction']

/**
 * Remove agy's UI-only metadata fields from a tool's arguments, unless the
 * harness tool's own schema declares a property with that name.
 *
 * @param {object | undefined} args
 * @param {{parameters?: any} | undefined} tool
 * @returns {object | undefined}
 */
export function stripAgyMetaArgs(args, tool) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return args
  const properties = tool?.parameters?.properties
  let result = args
  for (const key of AGY_META_ARGS) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) continue
    if (properties !== null && typeof properties === 'object' && Object.prototype.hasOwnProperty.call(properties, key)) continue
    if (result === args) result = { ...args }
    delete result[key]
  }
  return result
}

/**
 * Canonical text for comparing tool arguments. Key order must not matter:
 * the stream event and the MCP request serialize the same object separately.
 */
function canonicalArgs(value) {
  if (value === undefined) return undefined
  const normalize = (item) => {
    if (Array.isArray(item)) return item.map(normalize)
    if (item !== null && typeof item === 'object') {
      const ordered = {}
      for (const key of Object.keys(item).sort()) ordered[key] = normalize(item[key])
      return ordered
    }
    return item
  }
  try {
    return JSON.stringify(normalize(value))
  } catch {
    return undefined
  }
}

/**
 * Tool calls Antigravity made whose results the harness has not produced yet.
 *
 * Unlike the Claude design there is no pre-dispatch hook carrying the child's
 * own call id: the stream event and the MCP request are two independent
 * channels, and either may arrive first. Delivery and waiting are therefore
 * decoupled by {@link expect} and {@link call}, keyed on the tool name and
 * canonical arguments. Matching by name alone breaks when a model issues
 * parallel calls to the same tool: the MCP requests can arrive in a different
 * order than the announcements and would receive each other's results.
 */
export class PendingTools {
  constructor() {
    /** @type {Map<string, {name: string, argsKey: string | undefined, result: PromiseWithResolvers<any>}>} */
    this.byId = new Map()
    /** @type {Map<string, string[]>} announced-but-not-yet-claimed ids, per tool. */
    this.queues = new Map()
    /** @type {Map<string, {key: string | undefined, resolve: (id: string | undefined) => void}[]>} calls that arrived before their announcement. */
    this.waiters = new Map()
    /**
     * Reject harness tool calls immediately while the adapter replays prior
     * conversation context in intermediate prompts; no harness turn exists to
     * answer them yet, so parking would deadlock the replay.
     */
    this.rejecting = false
  }

  /** Announce a call the harness is about to be asked to run. */
  expect(id, name, args) {
    const argsKey = canonicalArgs(args)
    const known = this.byId.get(id)
    if (known !== undefined) {
      if (known.name !== name) throw new Error(`mismatched Antigravity tool call ${id}`)
      return
    }
    this.byId.set(id, { name, argsKey, result: withResolvers() })
    const queue = this.queues.get(name) ?? []
    queue.push(id)
    this.queues.set(name, queue)
    // A `tools/call` may have arrived before this announcement; hand it the id.
    const waiting = this.waiters.get(name)
    if (waiting !== undefined && waiting.length > 0) {
      let index = -1
      if (argsKey !== undefined) {
        index = waiting.findIndex((item) => item.key === argsKey)
        if (index === -1) index = waiting.findIndex((item) => item.key === undefined)
      } else {
        index = 0
      }
      if (index !== -1) {
        const [waiter] = waiting.splice(index, 1)
        if (waiting.length === 0) this.waiters.delete(name)
        const position = queue.indexOf(id)
        if (position !== -1) queue.splice(position, 1)
        if (queue.length === 0) this.queues.delete(name)
        waiter.resolve(id)
      }
    }
  }

  /** Remove the first matching pending id from a tool's queue. */
  #claim(name, key) {
    const queue = this.queues.get(name)
    if (queue === undefined || queue.length === 0) return undefined
    let index = -1
    if (key === undefined) {
      index = 0
    } else {
      index = queue.findIndex((id) => this.byId.get(id)?.argsKey === key)
      if (index === -1) index = queue.findIndex((id) => this.byId.get(id)?.argsKey === undefined)
    }
    if (index === -1) return undefined
    const [id] = queue.splice(index, 1)
    if (queue.length === 0) this.queues.delete(name)
    return id
  }

  /**
   * Wait for the harness's answer. Called from inside the MCP handler, so this
   * promise is what keeps the Antigravity turn parked.
   *
   * @param {string} name - harness tool name.
   * @param {object | undefined} [args] - arguments the MCP request carried.
   * @returns {Promise<{content: object[], isError?: boolean}>} MCP result.
   */
  async call(name, args) {
    if (this.rejecting) {
      return {
        content: [
          {
            type: 'text',
            text: 'Tools are unavailable while Antigravity replays prior conversation context. Reply with exactly: ACK.',
          },
        ],
        isError: true,
      }
    }
    const key = canonicalArgs(args)
    let id = this.#claim(name, key)
    if (id === undefined) {
      // The MCP request beat the stream event. Wait for the announcement, but
      // not forever: with MCP timeouts disabled a stuck handler would park the
      // child with no way out.
      const waited = withResolvers()
      const waiters = this.waiters.get(name) ?? []
      const waiter = { key, resolve: waited.resolve }
      waiters.push(waiter)
      this.waiters.set(name, waiters)
      const timeout = setTimeout(() => {
        const index = waiters.indexOf(waiter)
        if (index !== -1) waiters.splice(index, 1)
        if (waiters.length === 0) this.waiters.delete(name)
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
    if (block.type === 'image' && block.offloaded === true) {
      content.push({ type: 'text', text: offloadedImagePlaceholder(block.attachment) })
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
