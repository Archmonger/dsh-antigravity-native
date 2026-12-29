/**
 * The `antigravity-native` provider: Gemini models served by the user's own
 * Google Antigravity CLI (`agy`) in headless ACP (default) or stream-json mode.
 *
 * DESIGN, PORTED FROM dsh-claude-agent
 *
 * - The plugin runs the `agy` program the user installed and signed in with.
 *   It never reads Antigravity's saved login, never runs an OAuth flow, and
 *   never sits between agy and Google: every model request is made by `agy`
 *   itself. A Google account, an enterprise license or a proxy all keep
 *   working, because authentication stays where Google put it.
 * - Antigravity's sensitive built-in actions are denied at launch, so the
 *   harness owns tools, history, compaction and UI; its tools reach agy over a
 *   per-session MCP bridge (a Unix socket this process serves, proxied by a
 *   stdio bridge agy spawns).
 * - A tool round is two harness calls but one agy turn, so the process is
 *   parked at the tool boundary and resumed with the results. Antigravity has
 *   no pre-dispatch hook, so the boundary is detected by the MCP dispatch
 *   signal, with stream quiescence as a fallback; calls are matched by name
 *   and arguments, with first-in-first-out matching as a fallback.
 * - ACP switches model and effort in the live session. Launch-setting changes
 *   on either transport restart the process and resume the conversation, and
 *   a system-prompt change forces a fresh replay with the new system text.
 * - The wire transport is config-gated: `acp` (default) drives `agy acp` and
 *   adds session resume, image input, validated per-model effort selection
 *   and in-session model/effort switches. The older `stream-json` transport
 *   stays available. Thought-chunk mapping is ready for future agy builds;
 *   current builds emit no thought text on either surface.
 *
 * @module dsh-antigravity-native/adapter
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ModelCatalog, defaultContextWindow } from './catalog.js'
import { childEnv, which } from './env.js'
import { captureHostContext, HostFetchBridge } from './host-fetch-bridge.js'
import { clampEffort } from './effort.js'
import { llmError } from './errors.js'
import { buildWireRequest, openAiResponseChunks, serializeWireRequestBody } from './openai-wire.js'
import { WireServer } from './mtm-server.js'
import {
  REPLAY_CHUNK_BYTES,
  chunkBlocks,
  collectToolResults,
  contentBytes,
  groups,
  hash,
  matchPrefix,
  messageBlocks,
  replyGroup,
  sessionWorkspace,
  systemText,
  unseenParts,
  userMessagesSince,
} from './history.js'
import { HarnessMcpConfig, harnessEntry } from './mcp-config.js'
import { AcpSession } from './acp.js'
import { AgySession, abortError, launchAgy, QUIESCE_MS, withDeadline } from './session.js'
import { RecordStore, stateDir } from './store.js'
import { PendingTools, SERVER_NAME, mcpResult, selectBridgeTools, toolsFingerprint } from './tools.js'
import { CONTEXT_RESERVE_BYTES, estimateTokens, fitContext, fitInline, INLINE_RESULT_BYTES, inlineBytes } from './inline-budget.js'
import { ToolSocketServer } from './socket-server.js'
import { Turn } from './turn.js'
import {
  contextBlocksToHydrationSteps,
  hydrateAgyConversationDb,
  waitForFile,
  waitForSqliteWalClear,
} from './trajectory-hydrate.js'

export const PROVIDER = 'antigravity-native'
export const PROVIDER_NAME = 'Antigravity Native'

const IDLE_MS = 5 * 60_000
const START_TIMEOUT_MS = 30_000

/**
 * Antigravity built-in actions denied at launch so the harness owns every tool.
 *
 * agy's permission grants are `action(target)` strings, NOT tool names:
 * bare names like `run_command` are invalid grant strings that agy discards
 * with a warning (verified against agy 1.5.30's permission store). The
 * action vocabulary (https://antigravity.google/docs/permissions/) covers
 * the sensitive built-ins — `command(*)` for shell execution,
 * `write_file(*)` for writes (`edit_file` is covered by it), `read_url(*)` /
 * `execute_url(*)` for the web. `read_file` is not denied globally: agy's
 * lazy MCP loader reads the cached tool schemas under `<appDataDir>/mcp`, so
 * that directory is allowed, while workspace roots and existing siblings
 * along the cache's ancestor chain are denied with path-scoped rules. On
 * stream-json remaining paths fall to agy's Ask (auto-denied); on ACP the
 * client gate always allows, because rejecting there kills the turn.
 *
 * These are denials agy enforces INTERNALLY: the tool call fails before
 * the client permission gate is reached, the model receives the error and
 * the turn continues. A rejection at the client gate instead ends the turn
 * after the reasoning streamed so far, so enforcement must live here and the
 * client gate in `lib/acp.js` must never reject.
 */
const ACTION_DENY = ['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)']

/** The default `--cli_dir_name`: the agy cli subdirectory this plugin owns. */
const DEFAULT_CLI_DIR = 'dsh-antigravity-native'

/** agy's reasoning effort vocabulary — the levels `--effort` accepts. */
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'none'])

/** A model id that already encodes an effort level (`gemini-4-neon-high`). */
const VARIANT_ID = /-(?:low|medium|high|xhigh|max)$/

/** Display label for one effort id, in agy's own naming. */
function effortName(id) {
  if (id === 'xhigh') return 'XHigh'
  return id.charAt(0).toUpperCase() + id.slice(1)
}

/**
 * The harness effort vocabulary vs agy's: `minimal` is the harness floor for
 * agy's `low`; `none` is a native agy level (`--effort none`).
 */
function mapEffort(id) {
  if (id === undefined || id === null) return undefined
  const text = String(id)
  if (text === 'minimal') return 'low'
  return EFFORTS.has(text) ? text : undefined
}

/** Whether `target` is `root` itself or a descendant of it. */
function isInsideDir(root, target) {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Every existing sibling of `allowed` at every level from its parent up to the
 * filesystem root.
 *
 * Deny precedence means `read_file(<dir>)` also covers the schema cache when
 * the cache lives inside the directory. Denying the siblings instead leaves
 * the cache's whole ancestor chain open while blocking every existing
 * neighbor, confining agy's built-in reader to the schema cache through
 * agy's own graceful settings-level denials.
 */
export function denyOutside(allowed, { skipParents = [], stopAt } = {}) {
  const skip = new Set(skipParents.map((dir) => resolve(dir)))
  const tempRoot = resolve(tmpdir())
  const stop = stopAt === undefined ? undefined : resolve(stopAt)
  const denies = []
  let node = resolve(allowed)
  while (true) {
    if (stop !== undefined && node === stop) break
    const parent = dirname(node)
    if (parent === node) break
    // Parents under the shared temp root hold test/transient directories that
    // appear and vanish while agy runs; scanning them would make the settings
    // JSON unstable and force pointless relaunches.
    if (!skip.has(parent) && !(stop === undefined && isInsideDir(tempRoot, parent))) {
      let entries = []
      try {
        entries = readdirSync(parent).sort()
      } catch {
        entries = []
      }
      for (const name of entries) {
        const sibling = join(parent, name)
        if (sibling !== node) denies.push(sibling)
      }
    }
    node = parent
  }
  return denies
}

/** A small async mutex: one harness step at a time per session. */
class Mutex {
  constructor() {
    this.tail = Promise.resolve()
  }

  async acquire() {
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const previous = this.tail
    this.tail = previous.then(() => gate)
    await previous
    return release
  }
}

/** Read a config value that may be a plain value or a reactive Schemastery field. */
function value(config, key, fallback) {
  const raw = config?.[key] ?? fallback
  return raw !== null && typeof raw === 'object' && typeof raw.get === 'function' ? raw.get() : raw
}

/** Deeply unwrap a config object. */
function plain(input) {
  if (input === null || input === undefined) return input
  if (typeof input.get === 'function') return plain(input.get())
  if (Array.isArray(input)) return input.map(plain)
  if (typeof input === 'object') {
    const result = {}
    for (const [key, item] of Object.entries(input)) result[key] = plain(item)
    return result
  }
  return input
}

/** Merge the user's `settings` config over the plugin's permission baseline. */
function mergeSettings(base, extra) {
  const merged = { ...base, ...extra }
  const permissions = { ...(base.permissions ?? {}), ...(extra.permissions ?? {}) }
  const allow = [...(base.permissions?.allow ?? []), ...(extra.permissions?.allow ?? [])]
  const deny = [...(base.permissions?.deny ?? []), ...(extra.permissions?.deny ?? [])]
  if (Object.keys(permissions).length > 0 || allow.length > 0 || deny.length > 0) {
    merged.permissions = { ...permissions, ...(allow.length > 0 ? { allow } : {}), ...(deny.length > 0 ? { deny } : {}) }
  }
  return merged
}

export class AntigravityAdapter {
  /**
   * @param {{config: object, ctx: any, log?: any, wire?: boolean, bridgeModelFetch?: boolean, contextEstimates?: boolean}} input
   */
  constructor({ config, ctx, log, wire = false, bridgeModelFetch = true, contextEstimates = false }) {
    this.config = config
    this.ctx = ctx
    this.log = log
    this.warnedSchemaContainment = false
    if (wire === true) {
      this.wireMode = true
      this.activeWireStreams = 0
      this.retiring = false
      this.cleanupPromise = undefined
      // The registered provider is a thin OpenAI Chat Completions client. The
      // core adapter still owns agy, tools, history, replay and ACP, but is
      // driven from the loopback wire server and makes no host-fetch bridge.
      // Its output is encoded for the wire, where a `context-estimate` chunk
      // becomes a flagged usage sample for middleware meters and is dropped
      // again by this plugin's decoder (see openai-wire CONTEXT_ESTIMATE_FIELD).
      this.core = new AntigravityAdapter({ config, ctx, log, wire: false, bridgeModelFetch: false, contextEstimates: true })
      this.catalog = this.core.catalog
      this.wireServer = new WireServer({ core: this.core, log })
      return
    }
    this.wireMode = false
    this.contextEstimates = contextEstimates === true
    this.bridgeModelFetch = bridgeModelFetch !== false
    this.entries = new Map()
    this.store = new RecordStore()
    this.hostFetch = this.bridgeModelFetch ? new HostFetchBridge({ log }) : undefined
    this.mcpConfig = new HarnessMcpConfig(this.#mcpConfigPath())
    // ACP registers the bridge per session (`session/new` mcpServers); only
    // stream-json needs the global config file.
    if (this.#transport() === 'stream-json') {
      if (!this.mcpConfig.install() && this.mcpConfig.error !== undefined) {
        this.log?.warn?.('antigravity-native: could not install MCP config: %s', this.mcpConfig.error)
      }
    } else {
      // Older versions installed the bridge globally even for ACP. ACP now
      // registers it per session, so drop an unowned legacy entry to avoid
      // agy seeing a duplicate, stale dsh-harness server.
      this.mcpConfig.removeStale()
    }
    this.catalog = new ModelCatalog({
      launch: () => ({
        executable: this.#executable(),
        env: this.#childEnv(undefined, undefined),
        cwd: this.#cwd(),
      }),
      models: () => plain(value(this.config, 'models')),
      maxContextWindow: Number(value(this.config, 'maxContextWindow', 0)),
      log,
      onChange: () => ctx.llm?.emitAdaptersUpdated?.(),
    })
  }

  /** Stop every Antigravity process, remove the MCP config entry, flush state. */
  async dispose() {
    if (this.wireMode) {
      this.retiring = true
      if (this.activeWireStreams === 0) return this.#cleanupWire()
      // An HMR reload can dispose this adapter while a chat turn is streaming
      // through its loopback server. Do not cut the active stream; it keeps
      // the old server and core alive and cleans them up once it finishes.
      return
    }
    await Promise.all(
      [...this.entries.values()].map(async (entry) => {
        this.#cancelIdle(entry)
        await this.#stop(entry)
      }),
    )
    this.entries.clear()
    await this.hostFetch?.close()
    this.store.close()
    this.mcpConfig.uninstall()
  }

  #cleanupWire() {
    if (this.cleanupPromise === undefined) {
      this.cleanupPromise = (async () => {
        await this.wireServer.close()
        await this.core.dispose()
      })()
    }
    return this.cleanupPromise
  }

  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAME }
  }

  /** This route declares no provider-side image pricing. */
  imageRequestPricing() {
    return undefined
  }

  /** Send normalized images unchanged; Gemini accepts the normalized types. */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  /** agy retries its own requests, so the harness must not retry again. */
  providerRetryPolicy() {
    return {
      mode: 'normal',
      maxRetries: 0,
      retryableCodes: [],
      initialDelayMs: 500,
      maxDelayMs: 500,
      jitterRatio: 0,
    }
  }

  async listModels(provider) {
    return this.catalog.list().map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      ...(typeof model.description === 'string' ? { description: model.description } : {}),
      // stream-json's input parser accepts only text content blocks; ACP
      // accepts image blocks ({type, data, mimeType}).
      inputModalities: this.#transport() === 'acp' ? ['text', 'image'] : ['text'],
    }))
  }

  async resolveModel(provider, model) {
    const known = await this.catalog.get(model)
    const efforts = Array.isArray(known.efforts) ? known.efforts.filter((id) => EFFORTS.has(id)) : []
    return {
      provider,
      id: model,
      name: known.name ?? model,
      ...(typeof known.description === 'string' ? { description: known.description } : {}),
      // Mirror listModels: only ACP's input accepts image content blocks.
      inputModalities: this.#transport() === 'acp' ? ['text', 'image'] : ['text'],
      context: { contextWindow: known.contextWindow ?? defaultContextWindow(model) },
      // The levels the native picker offers beside the model; the choice
      // arrives as `options.reasoningEffort` and rides out as `--effort`.
      ...(efforts.length > 0 ? { reasoning: { efforts: efforts.map((id) => ({ id, name: effortName(id) })) } } : {}),
    }
  }

  async prepareCall(provider, model) {
    return {
      model: await this.resolveModel(provider, model),
      stream: (options) => this.stream(options),
    }
  }

  /**
   * Stream one harness step.
   *
   * @param {any} options - `GenerateOptions`.
   * @returns {AsyncGenerator<object, void, void>} stream chunks.
   */
  async *stream(options) {
    // Capture the active host async context (including any plugin-owned
    // AsyncLocalStorage) while the harness is dispatching this model call.
    const hostContext = captureHostContext()
    if (this.wireMode) {
      if (this.retiring) {
        throw llmError('Antigravity provider is shutting down', 'PROVIDER_ERROR')
      }
      yield* this.#wireStream(options, hostContext)
      return
    }
    // Side calls (titles, summaries, DSH compaction) always run in their own
    // ephemeral process. A compaction call carries a request built from the
    // region being summarized, not necessarily the live conversation; sending
    // it into a warm conversation would pollute that session, and a failed
    // compaction would leave the live agy conversation ahead of the DSH surface.
    if (options.sessionId === undefined || options.purpose !== undefined) {
      yield* this.#ephemeral(options, hostContext)
      return
    }

    const key = String(options.sessionId)
    const entry = this.#entry(key)
    const release = await entry.lock.acquire()
    this.#cancelIdle(entry)
    try {
      yield* this.#turn(entry, options, hostContext)
    } finally {
      release()
      this.#armIdle(entry)
    }
  }

  #entry(key) {
    let entry = this.entries.get(key)
    if (entry === undefined) {
      entry = {
        key,
        lock: new Mutex(),
        process: undefined,
        record: this.store.get(key),
        idle: undefined,
      }
      this.entries.set(key, entry)
    }
    return entry
  }

  /** Value following one of the accepted flag spellings in extraArgs. */
  #extraFlag(...names) {
    const extra = plain(value(this.config, 'extraArgs'))
    const args = Array.isArray(extra) ? extra.map(String) : []
    for (const name of names) {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === name) return args[i + 1]
        if (typeof args[i] === 'string' && args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1)
      }
    }
    return undefined
  }

  /** Every value of a repeatable extra flag (`--add-dir`, alias forms). */
  #extraFlagValues(...names) {
    const extra = plain(value(this.config, 'extraArgs'))
    const args = Array.isArray(extra) ? extra.map(String) : []
    const values = []
    for (const name of names) {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === name && i + 1 < args.length) values.push(args[i + 1])
        else if (typeof args[i] === 'string' && args[i].startsWith(`${name}=`)) {
          values.push(args[i].slice(name.length + 1))
        }
      }
    }
    return values.filter((value) => typeof value === 'string' && value.length > 0)
  }

  /** Workspace roots agy considers auto-allowed: cwd plus `--add-dir`. */
  #workspaceRoots(cwdInput) {
    const cwd = resolve(cwdInput ?? this.#cwd())
    const roots = [cwd]
    for (const dir of this.#extraFlagValues('--add-dir', '--add_dir')) {
      const resolved = resolve(cwd, dir)
      if (!roots.includes(resolved)) roots.push(resolved)
    }
    return roots
  }

  /** Absolute app-data root where agy keeps conversations and mcp caches. */
  #appDataRoot() {
    const appDataDir = this.#appDataDir()
    return isAbsolute(appDataDir) ? resolve(appDataDir) : resolve(this.#geminiDir(), appDataDir)
  }

  /** Directory agy's lazy MCP loader writes tool schemas into. */
  #schemaDir() {
    return join(this.#appDataRoot(), 'mcp')
  }

  /**
   * Directory for tool output too large for agy's inline MCP cap (see
   * inline-budget.js): inside the conversation's own `brain/<id>/` directory,
   * next to agy's spill files. agy's hardcoded protection boundary blocks
   * `read_file` everywhere else under its app-data root (verified live: a
   * sibling `dsh-tool-output/` and `brain/dsh-tool-output/` are both denied,
   * whatever the permissions allow), but lets a conversation read its own
   * brain directory. Undefined when the conversation id is not known.
   */
  #overflowDir(conversationId) {
    if (typeof conversationId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(conversationId)) return undefined
    return join(this.#appDataRoot(), 'brain', conversationId, 'dsh-tool-output')
  }

  /** The Gemini config root agy will use (`geminiDir`). */
  #geminiDir() {
    return (
      this.#extraFlag('--gemini-dir', '--gemini_dir') ??
      (process.env.ANTIGRAVITY_GEMINI_DIR && process.env.ANTIGRAVITY_GEMINI_DIR.length > 0
        ? process.env.ANTIGRAVITY_GEMINI_DIR
        : join(homedir(), '.gemini'))
    )
  }

  /** The app-data directory agy will use (may be absolute). */
  #appDataDir() {
    return (
      this.#extraFlag('--app-data-dir', '--app_data_dir') ??
      (process.env.ANTIGRAVITY_APP_DATA_DIR && process.env.ANTIGRAVITY_APP_DATA_DIR.length > 0
        ? process.env.ANTIGRAVITY_APP_DATA_DIR
        : 'antigravity-cli')
    )
  }

  /** The stream-json MCP config file in the Gemini directory agy will read. */
  #mcpConfigPath() {
    const configured = value(this.config, 'mcpConfigPath')
    if (typeof configured === 'string' && configured.length > 0) return configured
    return join(this.#geminiDir(), 'config', 'mcp_config.json')
  }

  #quiesceMs() {
    const configured = Number(value(this.config, 'parkQuiesceMs'))
    return Number.isFinite(configured) && configured > 0 ? configured : QUIESCE_MS
  }

  #executable() {
    const configured = value(this.config, 'executable')
    const found = which(typeof configured === 'string' && configured.length > 0 ? configured : 'agy')
    if (found === undefined) {
      throw llmError(
        configured
          ? `Antigravity CLI executable "${configured}" was not found or is not executable.`
          : 'Antigravity CLI is not installed or `agy` is not on PATH. Install the Antigravity CLI and run `agy` once in a terminal to sign in.',
        'ANTIGRAVITY_MISSING',
      )
    }
    return found
  }

  #cwd(messages) {
    const configured = value(this.config, 'cwd')
    if (typeof configured === 'string' && configured.length > 0) return configured
    const workspace = sessionWorkspace(messages)
    return workspace !== undefined ? resolve(workspace) : process.cwd()
  }

  /** Whether Antigravity's native built-in tools are enabled (default false: use DSH tools). */
  #nativeTools() {
    return value(this.config, 'nativeTools', false) === true
  }

  /** Bridge filtering settings for {@link selectBridgeTools}. */
  #bridgeSettings() {
    const native = this.#nativeTools()
    const bridgeTools = value(this.config, 'bridgeTools', native ? 'plugins' : true)
    return {
      bridgeTools,
      coreTools: plain(value(this.config, 'coreTools')),
      bridgeToolNames: plain(value(this.config, 'bridgeToolNames')),
    }
  }

  /** Launch context used by the standalone usage reader (`agy usage --json`). */
  usageLaunch() {
    if (this.wireMode) return this.core.usageLaunch()
    return {
      executable: this.#executable(),
      env: this.#childEnv(undefined, undefined),
      cwd: this.#cwd(),
    }
  }

  #denyTools(cwdInput) {
    const configured = plain(value(this.config, 'denyTools'))
    const schemaDir = resolve(this.#schemaDir())
    const appDataRoot = resolve(this.#appDataRoot())
    const internalPaths = [
      join(appDataRoot, 'log'),
      join(appDataRoot, 'conversations'),
      join(appDataRoot, this.#cliDirName()),
      join(this.#geminiDir(), 'config'),
    ].filter((path) => !isInsideDir(path, schemaDir) && !isInsideDir(schemaDir, path))

    if (this.#nativeTools()) {
      // Lab-native tool priority: let Gemini use agy's own built-ins (shell,
      // file I/O, search) while keeping agy's internal state/config dirs denied.
      const base = internalPaths.map((path) => `read_file(${path})`)
      if (Array.isArray(configured)) base.push(...configured.map(String))
      return [...new Set(base)]
    }

    const workspaceDeny = []
    for (const root of this.#workspaceRoots(cwdInput)) {
      // Deny precedence would also block the schema-cache allow when a
      // workspace root and the app-data directory overlap. ACP's permission
      // gate allows whatever reaches it, so skipping the root deny there is
      // safe after a prominent warning. stream-json has no intervening gate;
      // refuse rather than silently exposing the root.
      if (isInsideDir(root, schemaDir) || isInsideDir(schemaDir, root)) {
        if (this.#transport() === 'acp') {
          if (!this.warnedSchemaContainment) {
            this.warnedSchemaContainment = true
            this.log?.warn?.(
              'antigravity-native: workspace root %s overlaps the Antigravity schema cache %s; the workspace read_file deny is skipped on ACP, where the permission gate allows whatever reaches it',
              root,
              schemaDir,
            )
          }
          continue
        }
        throw llmError(
          `Refusing to launch Antigravity with the stream-json transport: workspace root ${root} overlaps the Antigravity schema cache ${schemaDir}. Workspace read_file cannot be denied without also blocking the lazy MCP schema loader. Use the acp transport or set cwd/--add-dir outside the schema cache.`,
          'PROVIDER_ERROR',
        )
      }
      workspaceDeny.push(`read_file(${root})`)
    }
    // Skip the app-data root and the shared temp root when collecting
    // siblings: agy creates logs/conversations there during a session, and
    // /tmp changes constantly. Their fixed sensitive entries are added below
    // so the settings JSON stays stable across turns (a change would force a
    // needless process restart).
    const outside = [
      ...denyOutside(schemaDir, { skipParents: [appDataRoot] }),
      ...internalPaths,
    ].filter((path) => !isInsideDir(path, schemaDir) && !isInsideDir(schemaDir, path))
    const outsideDeny = outside.map((path) => `read_file(${path})`)
    // The baseline action rules always apply in legacy mode; user entries are appended.
    // Entries must be valid agy grant strings (`action(target)`); bare tool
    // names are silently discarded by agy.
    const base = [...ACTION_DENY, ...workspaceDeny, ...outsideDeny]
    if (Array.isArray(configured)) base.push(...configured.map(String))
    return [...new Set(base)]
  }

  /** The wire transport: `acp` (default) or `stream-json`. */
  #transport() {
    const configured = value(this.config, 'transport')
    return configured === 'stream-json' ? 'stream-json' : 'acp'
  }

  /**
   * The auto-compaction override for the agy child
   * (`AGY_CLI_AUTO_COMPACT_OVERRIDE`). agy treats it as the conversation's
   * context token budget: history beyond it is checkpointed (summarized) or
   * dropped before the request is serialized, and a turn whose newest input
   * alone exceeds it fails with "no messages fit within the context token
   * budget" (verified live on agy 1.6.3 with a 20K override). agy has no
   * "off" form and clamps values to the model's window, so the default `100%`
   * is the largest budget allowed: agy never compacts below the model's true
   * window, which leaves DSH's own compaction (replayed into a fresh agy
   * session) as the only mechanism in practice. The server default is far
   * lower (512,000 tokens in agy's checkpointer config). A configured value
   * may be any agy shape (`800K`, `95%`, a token count); an empty string or
   * `off` leaves agy's server default in place.
   */
  #autoCompactOverride() {
    const configured = value(this.config, 'autoCompactOverride')
    if (typeof configured !== 'string') return '100%'
    const trimmed = configured.trim()
    if (trimmed.length === 0 || trimmed.toLowerCase() === 'off') return undefined
    return trimmed
  }

  /** Whether to inherit ambient Google credential variables into the child. */
  #keepAuthEnv() {
    return value(this.config, 'keepAuthEnv', false) === true
  }

  /** The environment for one agy child process. */
  #childEnv(socketPath, token, hostFetchUrl) {
    return childEnv(socketPath, this.#autoCompactOverride(), token, {
      sanitizeAuth: !this.#keepAuthEnv(),
      ...(hostFetchUrl !== undefined ? { hostFetchUrl } : {}),
      ...(this.bridgeModelFetch === false ? { directModel: true } : {}),
    })
  }

  /**
   * Standard OpenAI wire path used by the registered provider. The request
   * runs through the host's `globalThis.fetch` inside the async context
   * captured from the DSH model call, so fetch/llm-stream middleware sees a
   * normal Chat Completions request and may rewrite it before the loopback
   * wire server feeds the result to agy.
   */
  async *#wireStream(options, hostContext) {
    this.activeWireStreams += 1
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    try {
      const request = await buildWireRequest(options, (attachment) => this.#readImage(attachment))
      const origin = await this.wireServer.ensure()
      if (options.signal?.aborted === true) controller.abort()
      else options.signal?.addEventListener('abort', onAbort, { once: true })
      const response = await hostContext(() =>
        globalThis.fetch(`${origin}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            ...request.headers,
            authorization: `Bearer ${this.wireServer.token}`,
          },
          body: serializeWireRequestBody(request.body),
          signal: controller.signal,
        }),
      )
      yield* openAiResponseChunks(response, controller.signal)
    } catch (error) {
      if (options.signal?.aborted === true) throw abortError()
      if (error?.name === 'AbortError' && controller.signal.aborted) throw abortError()
      throw error
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      this.activeWireStreams -= 1
      if (this.retiring && this.activeWireStreams === 0) {
        await this.#cleanupWire().catch((error) => {
          this.log?.warn?.('antigravity-native: deferred dispose failed: %s', error?.message ?? error)
        })
      }
    }
  }

  /** argv for the ACP transport; model and effort are protocol calls, not flags. */
  #acpArgs() {
    // `agy acp` has no inline `--settings` flag: the permissions policy
    // travels as a file in a dedicated cli directory the launch names.
    const args = ['acp', '--cli_dir_name', this.#cliDirName()]
    const extra = plain(value(this.config, 'extraArgs'))
    if (Array.isArray(extra)) args.push(...extra.map(String))
    return args
  }

  /** The agy cli subdirectory holding this plugin's settings file. */
  #cliDirName() {
    const configured = value(this.config, 'cliDirName')
    return typeof configured === 'string' && configured.length > 0 ? configured : DEFAULT_CLI_DIR
  }

  /**
   * The settings file agy reads when launched with `--cli_dir_name`.
   *
   * agy resolves the cli directory under its gemini dir (default
   * `~/.gemini`; `ANTIGRAVITY_GEMINI_DIR` or a `--gemini-dir` extra arg
   * override it) and its app-data dir (default `antigravity-cli`;
   * `ANTIGRAVITY_APP_DATA_DIR` or a `--app-data-dir` extra arg override
   * it). Conversations stay in the shared app-data directory, so relocating
   * the cli directory only moves settings and logs — resume is unaffected.
   */
  #settingsFile() {
    const geminiDir = this.#geminiDir()
    const appDataDir = this.#appDataDir()
    const base = isAbsolute(appDataDir) ? appDataDir : join(geminiDir, appDataDir)
    return join(base, this.#cliDirName(), 'settings.json')
  }

  /**
   * Write the permissions file the ACP launch will read, before spawning agy.
   *
   * Rewritten on every start so config edits take effect with the next
   * turn. A failure here fails the turn loudly instead of letting agy run
   * with its own default policy.
   */
  #writeSettingsFile(cwdInput) {
    const file = this.#settingsFile()
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${JSON.stringify(this.#permissionsDoc(cwdInput), null, 2)}\n`)
    } catch (error) {
      throw llmError(`Could not write the Antigravity permissions file (${file}): ${error.message}`, 'PROVIDER_ERROR', { cause: error })
    }
    return file
  }

  /** The model id the ACP surface receives; `auto` means the agent default. */
  #acpModel(model) {
    if (typeof model !== 'string' || model.length === 0) return undefined
    return model === 'auto' ? undefined : model
  }

  /** The MCP servers `session/new` registers: the harness bridge, when there are tools. */
  #mcpServers(socketPath, token, toolCount) {
    if (toolCount === 0 || socketPath === undefined) return []
    const entry = harnessEntry()
    return [
      {
        name: SERVER_NAME,
        ...entry,
        env: {
          ...(entry.env ?? {}),
          DSH_ANTIGRAVITY_SOCKET: socketPath,
          DSH_ANTIGRAVITY_TOKEN: token,
        },
      },
    ]
  }

  /**
   * The merged permissions document: the harness bridge allowed, agy's
   * sensitive built-in actions denied. Written to the cli-dir settings file
   * (ACP transport) and passed inline as `--settings` (stream-json).
   */
  #permissionsDoc(cwdInput) {
    const base = {
      // Headless stream-json defaults to Auto mode, where agy auto-allows
      // outside-workspace read_file even without an allow rule. Force Default
      // so the schema-cache allow and workspace deny below are authoritative.
      agentMode: '',
      permissions: {
        allow: [`mcp(${SERVER_NAME}/*)`, `read_file(${resolve(this.#schemaDir())})`],
        deny: this.#denyTools(cwdInput),
      },
    }
    const extra = plain(value(this.config, 'settings', {})) ?? {}
    return mergeSettings(base, extra)
  }

  /** The inline `--settings` document (stream-json transport only). */
  #settingsJson(cwdInput) {
    return JSON.stringify(this.#permissionsDoc(cwdInput))
  }

  /** argv for one `agy` launch; every choice is passed at launch. */
  #args({ model, effort, conversation, cwd }) {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json']
    // `auto` means the user's own agy default; agy rejects a literal `--model auto`.
    const auto = model === 'auto'
    if (typeof model === 'string' && model.length > 0 && !auto) args.push('--model', model)
    // agy rejects `--effort` beside a model id that already encodes a level
    // ("conflicts with --effort"), and `auto` has no selector feeding one.
    if (effort !== undefined && !auto && !VARIANT_ID.test(String(model ?? ''))) {
      const known = this.catalog?.models?.find((item) => item.id === model)
      const offered = Array.isArray(known?.efforts) ? known.efforts.filter((level) => EFFORTS.has(level)) : []
      args.push('--effort', offered.length > 0 ? clampEffort(offered, effort) : effort)
    }
    if (typeof conversation === 'string' && conversation.length > 0) args.push('--conversation', conversation)
    args.push('--settings', this.#settingsJson(cwd))
    const extra = plain(value(this.config, 'extraArgs'))
    if (Array.isArray(extra)) args.push(...extra.map(String))
    return args
  }

  /**
   * Facts that require a relaunch if they change. The tool list is tracked
   * separately by fingerprint because ACP registers tools at session/new.
   */
  #launchBase({ system, cwd }) {
    const launchCwd = cwd ?? this.#cwd()
    return JSON.stringify([
      this.#executable(),
      launchCwd,
      system ?? null,
      this.#settingsJson(launchCwd),
      this.#transport(),
      this.#extraFlagArgs(),
      this.#cliDirName(),
      this.#autoCompactOverride() ?? null,
      this.#mcpConfigPath(),
    ])
  }

  #extraFlagArgs() {
    const extra = plain(value(this.config, 'extraArgs'))
    return Array.isArray(extra) ? extra.map(String) : []
  }

  /** Model/effort are additionally switchable in-session on ACP. */
  #launchFacts({ system, model, effort, cwd }) {
    return JSON.stringify([this.#launchBase({ system, cwd }), model ?? null, effort ?? null])
  }

  /** The runtime note and system text prepended to the first user message. */
  #systemBlocks(system) {
    const blocks = [
      '<runtime_info>You are running in DeepSeek Harness through Antigravity Native. Mention this only when asked.</runtime_info>\n',
    ]
    if (typeof system === 'string' && system.trim().length > 0) blocks.push(system.trim())
    return blocks.map((text) => ({ type: 'text', text }))
  }

  /**
   * Send one context-only user step and drain its response.
   *
   * Replay chunks are not part of the harness turn: their output is discarded
   * and any harness tool call the model attempts is answered immediately with
   * an error instead of parking on a harness result that will never arrive.
   */
  async #sendReplayStep(session, pending, blocks, options) {
    pending.rejecting = true
    try {
      session.begin(blocks)
      for await (const _event of session.read(options.signal, undefined, [])) {
        // Context replay output is intentionally discarded.
      }
    } finally {
      pending.rejecting = false
    }
  }

  /**
   * Keep every user step agy receives below its per-step input limit.
   *
   * agy truncates a single user message from the tail at ~131,072 tokens,
   * which silently dropped both prior history and the current request when a
   * large DSH conversation entered a fresh Antigravity session. Context is
   * therefore sent in acknowledged, context-only steps when the combined
   * payload exceeds the safe byte budget; the final request step is returned
   * for the caller to begin and stream normally. A request that is itself
   * oversized is split into parts, with only the last part triggering the
   * answer.
   *
   * @param {any} session - AcpSession or AgySession.
   * @param {PendingTools} pending - shared MCP call registry.
   * @param {object[]} contextBlocks - system prompt and prior conversation.
   * @param {object[]} requestBlocks - the current user request.
   * @param {any} options - GenerateOptions (for the abort signal).
   * @returns {Promise<object[]>} blocks to pass to `session.begin`.
   */
  async #prepareReplay(session, pending, contextBlocks, requestBlocks, options) {
    if (contentBytes(contextBlocks) + contentBytes(requestBlocks) <= REPLAY_CHUNK_BYTES) {
      return [...contextBlocks, ...requestBlocks]
    }

    const contextSegments = contextBlocks.length > 0 ? chunkBlocks(contextBlocks, REPLAY_CHUNK_BYTES) : []
    for (let index = 0; index < contextSegments.length; index++) {
      const wrapped = [
        { type: 'text', text: `<conversation-context part="${index + 1}/${contextSegments.length}">` },
        ...contextSegments[index],
        {
          type: 'text',
          text:
            '</conversation-context>\nThis message is prior conversation context and system instructions for the ' +
            'current conversation, not a new request. Do not call tools, take actions, or answer anything in it. ' +
            'Reply with exactly: ACK',
        },
      ]
      await this.#sendReplayStep(session, pending, wrapped, options)
    }

    const requestSegments = requestBlocks.length > 0 ? chunkBlocks(requestBlocks, REPLAY_CHUNK_BYTES) : []
    if (requestSegments.length <= 1) return requestSegments[0] ?? []

    for (let index = 0; index < requestSegments.length - 1; index++) {
      const wrapped = [
        { type: 'text', text: `<user-message-part part="${index + 1}/${requestSegments.length}">` },
        ...requestSegments[index],
        {
          type: 'text',
          text:
            '</user-message-part>\nThis is part of the current user message. Do not answer yet; ' +
            'reply with exactly: ACK',
        },
      ]
      await this.#sendReplayStep(session, pending, wrapped, options)
    }
    return [
      {
        type: 'text',
        text:
          '<user-message-part-note>This is the final part of the current user message; the earlier parts ' +
          'appeared in the previous message(s). Treat all parts together as the current request and answer it now.' +
          '</user-message-part-note>',
      },
      ...requestSegments[requestSegments.length - 1],
    ]
  }

  async #start(entry, options, facts) {
    const { tools, model, effort, resume, cwd } = facts
    const pending = new PendingTools()
    const socketPath = join(stateDir(), `sock-${randomUUID()}.sock`)
    const token = randomBytes(32).toString('hex')
    let toolServer
    let session
    let child
    let hostFetchRoute
    try {
      entry.tools = tools
      if (tools.length > 0) {
        toolServer = new ToolSocketServer(socketPath, () => entry.tools ?? tools, pending, token)
        await toolServer.listen()
      }
      const transport = this.#transport()
      // ACP delivers the socket/token only in the harness MCP server's own
      // `mcpServers` entry, so agy's other MCP servers never inherit them.
      // stream-json reads one global config; its bridge learns the route from
      // agy's environment (which agy forwards to every MCP server it spawns).
      const streamSocket = transport === 'stream-json' && toolServer !== undefined
      if (this.bridgeModelFetch) {
        await this.hostFetch.ensure()
        hostFetchRoute = this.hostFetch.route(facts.hostContext)
      }
      const env = this.#childEnv(
        streamSocket ? socketPath : undefined,
        streamSocket ? token : undefined,
        hostFetchRoute?.baseUrl,
      )
      if (transport === 'acp') this.#writeSettingsFile(cwd)
      const launched = launchAgy({
        executable: this.#executable(),
        args:
          transport === 'acp'
            ? this.#acpArgs()
            : this.#args({ model, effort, conversation: resume, cwd }),
        env,
        cwd: cwd ?? this.#cwd(),
        onStderr: (line) => this.log?.debug?.('antigravity-native: %s', line),
      })
      child = launched.child
      const stderrTail = launched.stderrTail
      session =
        transport === 'acp'
          ? new AcpSession({
              child,
              stderrTail,
              cwd: cwd ?? this.#cwd(),
              tools,
              schemaDir: this.#schemaDir(),
              quiesceMs: this.#quiesceMs(),
              model: this.#acpModel(model),
              effort,
              mcpServers: this.#mcpServers(socketPath, token, tools.length),
              resumeSessionId: resume,
              log: this.log,
              onContextWindow: (size) => this.#recordContextWindow(model, size),
            })
          : new AgySession({
              child,
              stderrTail,
              conversationId: resume,
              tools: tools.length,
              quiesceMs: this.#quiesceMs(),
              log: this.log,
            })
      entry.process = {
        session,
        pending,
        toolServer,
        hostFetchRoute,
        launch: this.#launchFacts({ system: facts.system, model, effort, cwd }),
        base: this.#launchBase({ system: facts.system, cwd }),
        model,
        effort,
        system: facts.system,
        toolsFingerprint: toolsFingerprint(tools),
        parked: undefined,
      }
      await withDeadline(session.ready, START_TIMEOUT_MS, 'Antigravity did not start within 30 seconds.')
      return session
    } catch (error) {
      if (entry.process !== undefined) {
        await this.#stop(entry)
      } else {
        try {
          await session?.stop()
        } catch {
          // Cleanup is best effort on a failed launch.
        }
        if (session === undefined && child !== undefined && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Already gone.
          }
        }
        try {
          await toolServer?.close()
        } catch {
          // Nothing left to close.
        }
        hostFetchRoute?.release()
      }
      throw error
    }
  }

  /** agy's SQLite trajectory for one conversation. */
  #conversationDbPath(conversationId) {
    return join(this.#appDataRoot(), 'conversations', `${conversationId}.db`)
  }

  /**
   * Seed a freshly-created agy conversation with large DSH context without
   * spending model turns on acknowledgement chunks. Returns true only when
   * the database was written; the caller restarts on the same conversation.
   */
  async #hydrateConversation(conversationId, context) {
    if (this.#transport() !== 'acp' || typeof conversationId !== 'string' || conversationId.length === 0) {
      return false
    }
    if (contentBytes(context) <= REPLAY_CHUNK_BYTES) return false
    const steps = contextBlocksToHydrationSteps(context)
    if (steps.length === 0) return false
    const dbPath = this.#conversationDbPath(conversationId)
    await waitForSqliteWalClear(dbPath)
    if (!(await waitForFile(dbPath))) return false
    hydrateAgyConversationDb({ dbPath, sessionId: conversationId, steps })
    return true
  }

  /** Feed a reported context window to both a variant id and its base family. */
  #recordContextWindow(model, size) {
    if (typeof model !== 'string' || model.length === 0) return
    this.catalog.setContextWindow(model, size)
    const base = model.replace(VARIANT_ID, '')
    if (base !== model) this.catalog.setContextWindow(base, size)
  }

  async *#turn(entry, options, hostContext) {
    // A live process keeps one bridge route across turns; refresh the captured
    // DSH context to the current turn so attribution stays per-session.
    entry.process?.hostFetchRoute?.update(hostContext)
    const messages = options.messages ?? []
    // Middleware may append synthetic user messages (for example bili's
    // compaction nudge) to the wire request. They must reach agy for this
    // turn, but they are not part of DSH's durable history: forgetting them
    // in the session record keeps a warm agy conversation reusable on the next
    // DSH turn instead of forcing a fresh replay whenever a nudge was injected.
    let trackedMessages = messages.some((message) => message.trackedContent !== undefined)
      ? messages.map((message) => message.trackedContent !== undefined
        ? { ...message, content: message.trackedContent }
        : message)
      : messages
    if (messages.some((message) => message.role === 'user' && message.dshOrigin === true)) {
      let end = trackedMessages.length
      while (end > 0 && trackedMessages[end - 1].role === 'user' && trackedMessages[end - 1].dshOrigin !== true) end--
      if (end < trackedMessages.length) trackedMessages = trackedMessages.slice(0, end)
    }
    const current = groups(trackedMessages)
    const compaction = options.purpose === 'compaction'
    const rawTools = options.tools ?? (compaction ? entry.tools ?? [] : [])
    const tools = compaction ? (entry.tools ?? []) : selectBridgeTools(rawTools, this.#bridgeSettings())
    const cwd = this.#cwd(messages)
    entry.tools = tools
    const toolsKey = toolsFingerprint(tools)
    const system = systemText(options)
    const model = options.model
    const effort = mapEffort(options.reasoningEffort)
    const sessionKey = String(options.sessionId)
    const systemKey = hash(system ?? '')
    let record = entry.record ?? this.store.get(sessionKey)
    let continuation
    let continuationAfter = 0
    let forceFresh = false
    if (entry.process?.parked !== undefined) {
      const seen = record?.seen ?? []
      const matched = matchPrefix(seen, current)
      const results = collectToolResults(messages, entry.process.parked)
      const complete = [...entry.process.parked].every((id) => results.has(id))
      if (complete && matched === seen.length) {
        continuation = results
        continuationAfter = matched > 0 ? current[matched - 1].end : 0
      } else {
        await this.#stop(entry, 'the tool round no longer matches the history')
        // The parked agy turn cannot be resumed, and the saved transcript is
        // no longer a prefix of this history. Start over from the checkpoint.
        this.store.delete(sessionKey)
        entry.record = undefined
        record = undefined
      }
    }

    // A live process may only continue a history it has actually seen. An edit
    // or an undo breaks that prefix and the process is retired. A parked round
    // is not disturbed: its continuation has to be delivered first.
    if (entry.process !== undefined && entry.process.parked === undefined) {
      const process = entry.process
      const seen = record?.seen ?? []
      const matched = matchPrefix(seen, current)
      const systemChanged = (process.system ?? '') !== system
      if (record === undefined || process.session.ended || matched !== seen.length) {
        await this.#stop(entry, 'the history changed')
        continuation = undefined
        if (systemChanged) forceFresh = true
      } else {
        let launchBase
        try {
          launchBase = this.#launchBase({ system, cwd })
        } catch (error) {
          // This runs before the read-loop try/finally, so a missing agy or
          // an invalid launch setting must retire the live process here.
          await this.#stop(entry, 'launch settings check failed')
          throw error
        }
        if (process.base !== launchBase) {
          await this.#stop(entry, 'launch settings changed')
          continuation = undefined
          if (systemChanged) forceFresh = true
        } else if (process.model !== model || process.effort !== effort) {
          // ACP can switch model/effort in-session; stream-json relaunches.
          // Switching back to `auto` has no model id to select, so it relaunches
          // and lets agy pick its own default.
          if (this.#transport() === 'acp' && model !== 'auto' && typeof process.session.setModelEffort === 'function') {
            try {
              await process.session.setModelEffort(model, effort)
              process.model = model
              process.effort = effort
              process.launch = this.#launchFacts({ system, model, effort, cwd })
            } catch (error) {
              this.log?.debug?.('antigravity-native: in-session model switch failed (%s); restarting', error?.message ?? error)
              await this.#stop(entry, 'model switch failed')
              continuation = undefined
            }
          } else {
            await this.#stop(entry, 'model or effort changed')
            continuation = undefined
          }
        } else if (process.toolsFingerprint !== toolsKey) {
          // ACP registers the MCP tool catalog at session/new. Resume the
          // conversation on a fresh process when that surface changes.
          await this.#stop(entry, 'the tool surface changed')
          continuation = undefined
        }
      }
    }
    if (forceFresh) {
      this.store.delete(sessionKey)
      entry.record = undefined
      record = undefined
    }

    let fresh = entry.process === undefined
    let resume
    let start = 0
    if (!fresh) {
      // A live process already owns the matched prefix. Only the messages after
      // its last delivered message are new, plus any context republished since.
      const matched = record === undefined ? 0 : matchPrefix(record.seen, current)
      start = matched === 0 ? 0 : current[matched - 1].end
    }
    // Both transports can resume a saved conversation (ACP via session/resume,
    // stream-json via --conversation). A changed system prompt cannot: the new
    // system text must be replayed at the start of a fresh conversation.
    if (fresh && continuation === undefined && !forceFresh) {
      // Decide whether this history continues the saved Antigravity
      // conversation. Without a conversation id there is nothing to resume, so
      // the record is dropped and the whole history is replayed.
      if (record !== undefined) {
        const matched = matchPrefix(record.seen, current)
        const sameSystem = (record.system ?? hash('')) === systemKey
        if (matched === record.seen.length && typeof record.conversationId === 'string' && sameSystem) {
          if (matched >= current.length) {
            // Nothing new to say: this is a retry of a finished turn. Regenerate
            // it in a new conversation rather than resuming a turn that replied.
            this.store.delete(sessionKey)
            entry.record = undefined
            record = undefined
          } else {
            resume = record.conversationId
            // Start right after the last message agy saw so any context
            // republished since then travels with the new user input.
            start = matched === 0 ? 0 : current[matched - 1].end
          }
        } else {
          this.store.delete(sessionKey)
          entry.record = undefined
          record = undefined
        }
      }
      fresh = resume === undefined
    }

    if (entry.process === undefined) {
      try {
        await this.#start(entry, options, { system, tools, model, effort, resume, cwd, hostContext })
      } catch (error) {
        if (resume === undefined) throw error
        // The saved conversation is not resumable (moved, pruned, or the id is
        // stale). Start a fresh one and replay the whole history.
        this.log?.debug?.('antigravity-native: resume failed (%s); replaying from scratch', error?.message ?? error)
        this.store.delete(sessionKey)
        entry.record = undefined
        record = undefined
        // The retry opens a brand-new conversation: it has seen nothing, so the
        // replay must cover the whole history including the system blocks.
        resume = undefined
        fresh = true
        start = 0
        await this.#start(entry, options, { system, tools, model, effort, resume: undefined, cwd, hostContext })
      }
    }
    let process = entry.process
    if (process === undefined) throw llmError('Antigravity session failed to start', 'START_FAILED')

    const seen = current.map((group) => ({
      role: group.role,
      hash: group.hash,
      ...(group.provider !== undefined ? { provider: group.provider } : {}),
    }))
    let completed = false
    let parked = false
    let promptDelivered = false
    let abortTimer
    const onAbort = () => {
      void process.session.interrupt()
      // A child that is alive but wedged never answers the interrupt. Closing
      // stdin and signalling is the one teardown that does not need its cooperation.
      abortTimer = setTimeout(() => {
        if (options.signal?.aborted === true) void process.session.stop()
      }, 5000)
      abortTimer.unref?.()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      if (continuation !== undefined) {
        const extra = await this.#continuationContext(userMessagesSince(messages, continuationAfter))
        const results = [...continuation]
        const overflowDir = this.#overflowDir(process.session.conversationId)
        for (let index = 0; index < results.length; index++) {
          const [id, result] = results[index]
          const mcp = await mcpResult(result, (attachment) => this.#readImage(attachment))
          // agy hides any result over its ~10 KiB inline cap from the model
          // (text spilled to a file, images dropped); keep each one under it.
          // Harness context (bili compaction nudges, steering, reminders) is
          // appended after fitting with its size reserved, so a large tool
          // result can never push it into the overflow file unseen.
          const tail = index === results.length - 1 && extra.length > 0
            ? fitContext(extra, { dir: overflowDir, id, log: this.log, limit: CONTEXT_RESERVE_BYTES })
            : []
          const reserved = tail.length > 0 ? inlineBytes(tail) : 0
          const fitted = fitInline(mcp, {
            dir: overflowDir,
            id,
            log: this.log,
            limit: Math.max(2_048, INLINE_RESULT_BYTES - reserved),
          })
          if (tail.length > 0) fitted.content = [...fitted.content, ...tail]
          process.deliveredTokens = (process.deliveredTokens ?? 0) + estimateTokens(fitted)
          process.pending.resolve(id, fitted)
        }
        process.parked = undefined
        promptDelivered = true
      } else {
        const parts = await unseenParts(
          messages,
          fresh ? 0 : start,
          (attachment) => this.#readImage(attachment),
          this.#transport() === 'acp' ? 'acp' : 'text',
        )
        const request = parts.current
        // A rebuilt transcript can end on tool results rather than a user turn.
        // Say what to do instead of leaving agy waiting for a message.
        const last = messages[messages.length - 1]
        if (last !== undefined && (last.role !== 'user' || request.length === 0)) {
          request.push({ type: 'text', text: 'Continue the task from the conversation above.' })
        }
        // agy has no system-prompt flag: the runtime note and system text travel
        // prepended to the first message of a fresh conversation.
        let context = fresh ? [...this.#systemBlocks(system), ...parts.history] : parts.history
        if (context.length === 0 && request.length === 0) {
          throw llmError('The request carries no message Antigravity can read.', 'EMPTY_PROMPT')
        }
        if (fresh && this.#transport() === 'acp' && contentBytes(context) > REPLAY_CHUNK_BYTES) {
          const conversationId = process.session.conversationId
          if (typeof conversationId === 'string' && conversationId.length > 0) {
            const originalContext = context
            const dbPath = this.#conversationDbPath(conversationId)
            if (await waitForFile(dbPath, 1000)) {
              try {
                await this.#stop(entry, 'hydrating the conversation trajectory')
                if (await this.#hydrateConversation(conversationId, originalContext)) {
                  await this.#start(entry, options, {
                    system,
                    tools,
                    model,
                    effort,
                    resume: conversationId,
                    cwd,
                    hostContext,
                  })
                  process = entry.process
                  if (process === undefined) throw llmError('Antigravity session failed to start', 'START_FAILED')
                  context = []
                } else {
                  await this.#start(entry, options, { system, tools, model, effort, resume: undefined, cwd, hostContext })
                  process = entry.process
                  if (process === undefined) throw llmError('Antigravity session failed to start', 'START_FAILED')
                }
              } catch (error) {
                this.log?.debug?.(
                  'antigravity-native: trajectory hydration failed (%s); replaying instead',
                  error?.message ?? error,
                )
                if (entry.process !== undefined) await this.#stop(entry, 'hydration failed')
                await this.#start(entry, options, { system, tools, model, effort, resume: undefined, cwd, hostContext })
                process = entry.process
                if (process === undefined) throw llmError('Antigravity session failed to start', 'START_FAILED')
                context = originalContext
              }
            }
          }
        }
        const final = await this.#prepareReplay(process.session, process.pending, context, request, options)
        process.session.begin(final)
        promptDelivered = true
      }

      const turn = new Turn({
        tools,
        pending: process.pending,
        session: process.session,
        filterNotices: this.#transport() === 'stream-json',
      })
      process.session.resetUsage()
      const iterator = process.session.read(options.signal, undefined, tools)
      while (true) {
        const step = await iterator.next()
        if (step.done === true) break
        for (const chunk of turn.push(step.value)) yield chunk
      }
      if (process.session.hasStepUsage?.() === true) {
        // A model call read everything delivered so far.
        process.deliveredTokens = 0
      } else if (this.contextEstimates && continuation !== undefined) {
        // agy ran the next already-generated tool call without a model call,
        // so this step has no usage. Report the context it stands at.
        const last = process.session.lastCallContext?.()
        if (last !== undefined) {
          yield {
            type: 'context-estimate',
            promptTokens: last.promptTokens + last.outputTokens + (process.deliveredTokens ?? 0),
            cachedTokens: last.promptTokens,
          }
        }
      }
      const outcome = process.session.outcome
      if (outcome?.kind === 'tools') {
        parked = true
        process.parked = new Set(turn.replyBlocks.filter((block) => block.type === 'tool-call').map((block) => block.id))
        if (!compaction) this.#remember(entry, options, [...seen, replyGroup(turn.replyBlocks)], false)
      } else if (outcome?.kind === 'done') {
        process.parked = undefined
        if (!compaction) this.#remember(entry, options, [...seen, replyGroup(turn.replyBlocks)], false)
      } else {
        throw llmError('Antigravity ended the turn without a result.', 'PROVIDER_ERROR')
      }
      completed = true
    } catch (error) {
      if (options.signal?.aborted === true || error?.name === 'AbortError') {
        if (compaction) {
          // A side call must not rewrite the persistent session record.
        } else if (promptDelivered) {
          // Keep what agy already owns; the next input continues from the last
          // user message instead of replaying the whole conversation.
          this.#remember(entry, options, seen, true)
        } else {
          // A replay was cancelled before its final request was sent. Do not
          // record the full surface as seen when only some chunks may have
          // arrived; the next attempt must start from a complete fresh replay.
          this.store.delete(sessionKey)
          entry.record = undefined
        }
        await this.#stop(entry, 'the turn was cancelled')
        throw abortError()
      }
      if (compaction) {
        // Keep the main conversation record intact.
      } else if (resume !== undefined || !promptDelivered) {
        // Either the resumed conversation failed, or a fresh replay failed
        // before delivering the final request. Keeping a record here would let
        // a later retry resume a conversation that never received its full
        // history, so drop it and replay from scratch next time.
        this.store.delete(sessionKey)
        entry.record = undefined
      } else {
        this.#remember(entry, options, seen, true)
      }
      await this.#stop(entry, 'the turn failed')
      throw error
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      if (abortTimer !== undefined) clearTimeout(abortTimer)
      if (!completed && !parked) {
        // The consumer abandoned the stream. Nothing is waiting for its turn,
        // so the process is not worth keeping.
        if (compaction) {
          // Keep the main conversation record intact.
        } else if (promptDelivered) {
          this.#remember(entry, options, seen, true)
        } else {
          this.store.delete(sessionKey)
          entry.record = undefined
        }
        await this.#stop(entry, 'the stream was abandoned')
      }
    }
  }

  #remember(entry, options, seen, interrupted) {
    const id = String(options.sessionId)
    const process = entry.process
    if (process === undefined) return
    const record = {
      conversationId: process.session.conversationId,
      seen,
      interrupted,
      system: hash(systemText(options)),
    }
    entry.record = record
    this.store.set(id, record)
  }

  /**
   * MCP content carrying harness-injected context or steering input that
   * arrived while a tool round was parked. The tool result is the only
   * protocol-sanctioned channel that reaches agy before its next generation.
   *
   * @param {readonly any[]} messages
   * @returns {Promise<object[][]>} MCP content blocks, one array per message.
   */
  async #continuationContext(messages) {
    const content = []
    for (const message of messages) {
      const blocks = await messageBlocks(
        message,
        (attachment) => this.#readImage(attachment),
        true,
        'acp',
      )
      if (blocks.length === 0) continue
      const rawKind = typeof message.source?.kind === 'string' && message.source.kind.length > 0 ? message.source.kind : 'user'
      const kind = rawKind.replace(/[^a-zA-Z0-9_.:-]/g, '_')
      content.push([
        {
          type: 'text',
          text:
            `<harness-context source="${kind}">\n` +
            'Additional context from DeepSeek Harness for the next step; treat it as part of the conversation, not as tool output.\n',
        },
        ...blocks,
        { type: 'text', text: '\n</harness-context>' },
      ])
    }
    return content
  }

  /** One-shot calls (titles, summaries) get their own ephemeral process. */
  async *#ephemeral(options, hostContext) {
    const messages = options.messages ?? []
    const cwd = this.#cwd(messages)
    const tools = []
    const system = systemText(options)
    const model = options.model
    const effort = mapEffort(options.reasoningEffort)
    const transport = this.#transport()
    // Side calls launch their own agy and must still carry the harness
    // permission policy, not agy's stale or default policy.
    if (transport === 'acp') this.#writeSettingsFile(cwd)
    let hostFetchRoute
    let child
    let stderrTail
    let session
    let pending
    let turn
    try {
      if (this.bridgeModelFetch) {
        await this.hostFetch.ensure()
        hostFetchRoute = this.hostFetch.route(hostContext)
      }
      const startEphemeral = (resumeSessionId) => {
        const launched = launchAgy({
          executable: this.#executable(),
          args:
            transport === 'acp'
              ? this.#acpArgs()
              : this.#args({ model, effort, conversation: resumeSessionId, cwd }),
          env: this.#childEnv(undefined, undefined, hostFetchRoute?.baseUrl),
          cwd,
          onStderr: (line) => this.log?.debug?.('antigravity-native: %s', line),
        })
        child = launched.child
        stderrTail = launched.stderrTail
        session =
          transport === 'acp'
            ? new AcpSession({
                child,
                stderrTail,
                cwd,
                tools: [],
                schemaDir: this.#schemaDir(),
                quiesceMs: this.#quiesceMs(),
                model: this.#acpModel(model),
                effort,
                resumeSessionId,
                log: this.log,
                onContextWindow: (size) => this.#recordContextWindow(model, size),
              })
            : new AgySession({
                child,
                stderrTail,
                conversationId: resumeSessionId,
                tools: 0,
                quiesceMs: this.#quiesceMs(),
                log: this.log,
              })
        pending = new PendingTools()
        turn = new Turn({ tools, pending, session, filterNotices: transport === 'stream-json' })
      }
      startEphemeral(undefined)
      const parts = await unseenParts(
        messages,
        0,
        (attachment) => this.#readImage(attachment),
        transport === 'acp' ? 'acp' : 'text',
      )
      // A side call (title, summary) is a standalone task. The harness's prompt
      // is the instruction, prepended as agy has no system-prompt flag.
      const request = parts.current
      // A summary request often ends on an assistant message: the history is the
      // input and the system prompt is the instruction. Say so instead of
      // leaving a checkpoint that tells agy to wait for a user message.
      const last = messages[messages.length - 1]
      if (last !== undefined && (last.role !== 'user' || request.length === 0)) {
        request.push({ type: 'text', text: 'Follow the system instruction using the conversation above.' })
      }
      let context = [...this.#systemBlocks(system), ...parts.history]
      if (context.length === 0 && request.length === 0) {
        throw llmError('The request carries no message Antigravity can read.', 'EMPTY_PROMPT')
      }
      await withDeadline(session.ready, START_TIMEOUT_MS, 'Antigravity did not start within 30 seconds.')
      if (transport === 'acp' && contentBytes(context) > REPLAY_CHUNK_BYTES) {
        const conversationId = session.conversationId
        if (typeof conversationId === 'string' && conversationId.length > 0) {
          const originalContext = context
          const dbPath = this.#conversationDbPath(conversationId)
          if (await waitForFile(dbPath, 1000)) {
            try {
              await session.stop()
              if (await this.#hydrateConversation(conversationId, originalContext)) {
                startEphemeral(conversationId)
                await withDeadline(session.ready, START_TIMEOUT_MS, 'Antigravity did not start within 30 seconds.')
                context = []
              } else {
                startEphemeral(undefined)
                await withDeadline(session.ready, START_TIMEOUT_MS, 'Antigravity did not start within 30 seconds.')
              }
            } catch (error) {
              this.log?.debug?.(
                'antigravity-native: ephemeral trajectory hydration failed (%s); replaying instead',
                error?.message ?? error,
              )
              try {
                await session?.stop()
              } catch {
                // Best effort cleanup before fallback launch.
              }
              startEphemeral(undefined)
              await withDeadline(session.ready, START_TIMEOUT_MS, 'Antigravity did not start within 30 seconds.')
              context = originalContext
            }
          }
        }
      }
      const final = await this.#prepareReplay(session, pending, context, request, options)
      session.resetUsage()
      session.begin(final)
      const iterator = session.read(options.signal, undefined, tools)
      while (true) {
        const step = await iterator.next()
        if (step.done === true) break
        for (const chunk of turn.push(step.value)) yield chunk
      }
    } finally {
      try {
        if (session !== undefined) {
          await session.stop()
        } else if (child !== undefined && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Already gone.
          }
        }
      } finally {
        hostFetchRoute?.release()
      }
    }
  }

  async #readImage(attachment) {
    if (attachment === undefined || attachment === null) return undefined
    // Images decoded from a Chat Completions wire request carry their bytes
    // inline instead of a durable attachment-store reference.
    const inline = attachment.data
    if (typeof inline === 'string' || inline instanceof Uint8Array) {
      return {
        mediaType: attachment.mediaType ?? 'image/png',
        data: typeof inline === 'string' ? Buffer.from(inline, 'base64') : inline,
      }
    }
    const attachments = this.ctx?.get?.('attachments')
    if (attachments === undefined || typeof attachments.readImage !== 'function') return undefined
    try {
      const stored = await attachments.readImage(attachment)
      return { mediaType: attachment.mediaType ?? stored?.ref?.mediaType ?? 'image/png', data: stored.data }
    } catch (error) {
      this.log?.debug?.('antigravity-native: could not read image attachment: %s', error?.message ?? error)
      return undefined
    }
  }

  async #armIdle(entry) {
    this.#cancelIdle(entry)
    const process = entry.process
    if (process === undefined) return
    // A turn parked on tool results may wait on a subagent or a permission
    // prompt for a long time. Keep it, but never forever: an abandoned round
    // would otherwise leave an agy process alive until DSH exits.
    const minutes = Number(
      value(this.config, process.parked !== undefined ? 'parkedMinutes' : 'idleMinutes', process.parked !== undefined ? 30 : 5),
    )
    const delay = Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : IDLE_MS
    entry.idle = setTimeout(() => {
      entry.idle = undefined
      void this.#stop(entry, 'idle')
    }, delay)
    entry.idle.unref?.()
  }

  #cancelIdle(entry) {
    if (entry.idle !== undefined) clearTimeout(entry.idle)
    entry.idle = undefined
  }

  async #stop(entry, reason) {
    const process = entry.process
    entry.process = undefined
    if (process === undefined) return
    this.log?.debug?.('antigravity-native: stopping Antigravity process (%s)', reason ?? 'no reason')
    process.pending.clear()
    await process.session.stop()
    await process.toolServer?.close()
    process.hostFetchRoute?.release()
  }
}
