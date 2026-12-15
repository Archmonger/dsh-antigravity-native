/**
 * The `antigravity-agent` provider: Gemini models served by the user's own
 * Google Antigravity CLI (`agy`) in headless stream-json mode.
 *
 * DESIGN, PORTED FROM dsh-claude-agent
 *
 * - The plugin runs the `agy` program the user installed and signed in with.
 *   It never reads Antigravity's saved login, never runs an OAuth flow, and
 *   never sits between agy and Google: every model request is made by `agy`
 *   itself. A Google account, an enterprise license or a proxy all keep
 *   working, because authentication stays where Google put it.
 * - Antigravity's own tools are denied at launch, so the harness owns tools,
 *   history, compaction and UI; its tools reach agy over a per-session MCP
 *   bridge (a Unix socket this process serves, proxied by a stdio bridge
 *   agy spawns).
 * - A tool round is two harness calls but one agy turn, so the process is
 *   parked at the tool boundary and resumed with the results. Antigravity has
 *   no pre-dispatch hook, so the boundary is detected by stream quiescence
 *   and calls are matched by name, first-in-first-out.
 * - agy has no hot model switch and no system-prompt flag: launch settings
 *   changes restart the process (resuming the conversation), and the system
 *   text travels prepended to the first user message.
 * - The wire transport is config-gated: `acp` (default) drives `agy acp`,
 *   whose Agent Client Protocol stream carries the model's thinking; the
 *   older `stream-json` transport stays available but renders no thinking.
 *
 * @module dsh-antigravity-agent/adapter
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { ModelCatalog } from './catalog.js'
import { childEnv, which } from './env.js'
import { llmError } from './errors.js'
import {
  collectToolResults,
  groups,
  matchPrefix,
  replyGroup,
  systemText,
  unseenContent,
} from './history.js'
import { BRIDGE_PATH, HarnessMcpConfig } from './mcp-config.js'
import { AcpSession, acpEffort } from './acp.js'
import { AgySession, abortError, launchAgy, QUIESCE_MS, withDeadline } from './session.js'
import { RecordStore, stateDir } from './store.js'
import { PendingTools, SERVER_NAME, mcpResult } from './tools.js'
import { ToolSocketServer } from './socket-server.js'
import { Turn } from './turn.js'

export const PROVIDER = 'antigravity-agent'
export const PROVIDER_NAME = 'Antigravity Agent'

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
 * `read_file(*)` / `write_file(*)` for file access (a write implies the
 * read; `edit_file` is covered by `write_file`), `read_url(*)` /
 * `execute_url(*)` for the web.
 *
 * These are denials agy enforces INTERNALLY: the tool call fails before
 * the client permission gate is reached, the model receives the error and
 * the turn continues. A rejection at the client gate instead ends the turn
 * after the reasoning streamed so far, so enforcement must live here and
 * not in `lib/acp.js`'s gate.
 */
const ACTION_DENY = ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)']

/** The default `--cli_dir_name`: the agy cli subdirectory this plugin owns. */
const DEFAULT_CLI_DIR = 'dsh-antigravity-agent'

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
   * @param {{config: object, ctx: any, log?: any}} input
   */
  constructor({ config, ctx, log }) {
    this.config = config
    this.ctx = ctx
    this.log = log
    this.entries = new Map()
    this.store = new RecordStore()
    this.mcpConfig = new HarnessMcpConfig(value(this.config, 'mcpConfigPath'))
    this.mcpConfig.install()
    this.catalog = new ModelCatalog({
      launch: () => ({ executable: this.#executable(), env: childEnv(undefined, this.#autoCompactOverride()), cwd: this.#cwd() }),
      models: () => plain(value(this.config, 'models')),
      log,
      onChange: () => ctx.llm?.emitAdaptersUpdated?.(),
    })
  }

  /** Stop every Antigravity process, remove the MCP config entry, flush state. */
  async dispose() {
    for (const entry of this.entries.values()) {
      this.#cancelIdle(entry)
      await this.#stop(entry)
    }
    this.entries.clear()
    this.store.close()
    this.mcpConfig.uninstall()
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
      inputModalities: ['text', 'image'],
    }))
  }

  async resolveModel(provider, model) {
    const known = await this.catalog.get(model)
    const efforts = Array.isArray(known.efforts) ? known.efforts.filter((id) => EFFORTS.has(id)) : []
    const maxOutput = Number(value(this.config, 'maxOutputTokens'))
    return {
      provider,
      id: model,
      name: known.name ?? model,
      ...(typeof known.description === 'string' ? { description: known.description } : {}),
      context: { contextWindow: known.contextWindow ?? 200_000 },
      ...(Number.isFinite(maxOutput) && maxOutput > 0 ? { defaultMaxTokens: maxOutput } : {}),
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
    const primary = options.sessionId !== undefined && options.purpose === undefined
    if (!primary) {
      yield* this.#ephemeral(options)
      return
    }

    const key = String(options.sessionId)
    const entry = this.#entry(key)
    const release = await entry.lock.acquire()
    this.#cancelIdle(entry)
    try {
      yield* this.#turn(entry, options)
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

  #maxOutput() {
    const fromConfig = Number(value(this.config, 'maxOutputTokens'))
    return Number.isFinite(fromConfig) && fromConfig > 0 ? fromConfig : undefined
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

  #cwd() {
    const configured = value(this.config, 'cwd')
    return typeof configured === 'string' && configured.length > 0 ? configured : process.cwd()
  }

  #denyTools() {
    const configured = plain(value(this.config, 'denyTools'))
    // The baseline action rules always apply; user entries are appended.
    // Entries must be valid agy grant strings (`action(target)`); bare tool
    // names are silently discarded by agy.
    if (Array.isArray(configured)) return [...ACTION_DENY, ...configured.map(String)]
    return [...ACTION_DENY]
  }

  /** The wire transport: `acp` (default, streams thinking) or `stream-json`. */
  #transport() {
    const configured = value(this.config, 'transport')
    return configured === 'stream-json' ? 'stream-json' : 'acp'
  }

  /**
   * The auto-compaction threshold override for the agy child. The default
   * `100%` makes agy compact only at the last possible moment — the model's
   * full context window — while DSH's own session compression (which replays
   * into a fresh agy session whenever the history changes) stays the primary
   * mechanism. A configured value may be any agy override shape (`800K`,
   * `95%`, a token count); an empty string or `off` leaves agy's server
   * default in place.
   */
  #autoCompactOverride() {
    const configured = value(this.config, 'autoCompactOverride')
    if (typeof configured !== 'string') return '100%'
    const trimmed = configured.trim()
    if (trimmed.length === 0 || trimmed.toLowerCase() === 'off') return undefined
    return trimmed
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
    const extra = plain(value(this.config, 'extraArgs'))
    const args = Array.isArray(extra) ? extra.map(String) : []
    const flagValue = (name) => {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === name) return args[i + 1]
        if (typeof args[i] === 'string' && args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1)
      }
      return undefined
    }
    const geminiDir = flagValue('--gemini-dir') ?? process.env.ANTIGRAVITY_GEMINI_DIR ?? join(homedir(), '.gemini')
    const appDataDir = flagValue('--app-data-dir') ?? process.env.ANTIGRAVITY_APP_DATA_DIR ?? 'antigravity-cli'
    return join(geminiDir, appDataDir, this.#cliDirName(), 'settings.json')
  }

  /**
   * Write the permissions file the ACP launch will read, before spawning agy.
   *
   * Rewritten on every start so config edits take effect with the next
   * turn. A failure here fails the turn loudly instead of letting agy run
   * with its own default policy.
   */
  #writeSettingsFile() {
    const file = this.#settingsFile()
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${JSON.stringify(this.#permissionsDoc(), null, 2)}\n`)
    } catch (error) {
      throw llmError(`Could not write the Antigravity permissions file (${file}): ${error.message}`, 'PROVIDER_ERROR', { cause: error })
    }
    return file
  }

  /** The model id the ACP surface accepts: its option list carries base ids. */
  #acpModel(model) {
    if (typeof model !== 'string' || model.length === 0) return undefined
    // `auto` means the agent's own default; a variant id has no ACP option.
    if (model === 'auto' || VARIANT_ID.test(model)) return undefined
    return model
  }

  /** The MCP servers `session/new` registers: the harness bridge, when there are tools. */
  #mcpServers(socketPath, toolCount) {
    if (toolCount === 0 || socketPath === undefined) return []
    return [
      {
        name: SERVER_NAME,
        command: process.execPath,
        args: [BRIDGE_PATH],
        env: { DSH_ANTIGRAVITY_SOCKET: socketPath },
      },
    ]
  }

  /**
   * The merged permissions document: the harness bridge allowed, agy's
   * sensitive built-in actions denied. Written to the cli-dir settings file
   * (ACP transport) and passed inline as `--settings` (stream-json).
   */
  #permissionsDoc() {
    const base = {
      permissions: {
        allow: [`mcp(${SERVER_NAME}/*)`],
        deny: this.#denyTools(),
      },
    }
    const extra = plain(value(this.config, 'settings', {})) ?? {}
    return mergeSettings(base, extra)
  }

  /** The inline `--settings` document (stream-json transport only). */
  #settingsJson() {
    return JSON.stringify(this.#permissionsDoc())
  }

  /** argv for one `agy` launch; every choice is passed at launch. */
  #args({ model, effort, conversation }) {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json']
    // `auto` means the user's own agy default; agy rejects a literal `--model auto`.
    const auto = model === 'auto'
    if (typeof model === 'string' && model.length > 0 && !auto) args.push('--model', model)
    // agy rejects `--effort` beside a model id that already encodes a level
    // ("conflicts with --effort"), and `auto` has no selector feeding one.
    if (effort !== undefined && !auto && !VARIANT_ID.test(String(model ?? ''))) args.push('--effort', effort)
    if (typeof conversation === 'string' && conversation.length > 0) args.push('--conversation', conversation)
    args.push('--settings', this.#settingsJson())
    const extra = plain(value(this.config, 'extraArgs'))
    if (Array.isArray(extra)) args.push(...extra.map(String))
    return args
  }

  #launchFacts({ system, tools, model, effort }) {
    return JSON.stringify([
      this.#executable(),
      this.#cwd(),
      model ?? null,
      effort ?? null,
      system ?? null,
      this.#settingsJson(),
      tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
      this.#transport(),
    ])
  }

  /** The runtime note and system text prepended to the first user message. */
  #systemBlocks(system) {
    const blocks = [
      '<runtime_info>You are running in DeepSeek Harness through Antigravity Agent. Mention this only when asked.</runtime_info>',
    ]
    if (typeof system === 'string' && system.trim().length > 0) blocks.push(system.trim())
    return blocks.map((text) => ({ type: 'text', text }))
  }

  async #start(entry, options, facts) {
    const { tools, model, effort, resume } = facts
    const pending = new PendingTools()
    const socketPath = join(stateDir(), `sock-${randomUUID()}.sock`)
    let toolServer
    if (tools.length > 0) {
      toolServer = new ToolSocketServer(socketPath, () => tools, pending)
      await toolServer.listen()
    }
    const env = childEnv(toolServer === undefined ? undefined : socketPath, this.#autoCompactOverride())
    const transport = this.#transport()
    if (transport === 'acp') this.#writeSettingsFile()
    const { child, stderrTail } = launchAgy({
      executable: this.#executable(),
      args: transport === 'acp' ? this.#acpArgs() : this.#args({ model, effort, conversation: resume }),
      env,
      cwd: this.#cwd(),
      onStderr: (line) => this.log?.debug?.('antigravity-agent: %s', line),
    })
    const session =
      transport === 'acp'
        ? new AcpSession({
            child,
            stderrTail,
            cwd: this.#cwd(),
            tools,
            quiesceMs: this.#quiesceMs(),
            model: this.#acpModel(model),
            effort: acpEffort(effort),
            mcpServers: this.#mcpServers(socketPath, tools.length),
            log: this.log,
            // agy reports the model's real context window in its usage
            // updates; feed it to the catalog so the harness meter stops
            // showing the conservative 200k default.
            onContextWindow: (size) => this.catalog.setContextWindow(model, size),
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
      launch: this.#launchFacts(facts),
      model,
      parked: undefined,
    }
    try {
      await withDeadline(session.ready, START_TIMEOUT_MS, 'Antigravity did not start within 30 seconds.')
      return session
    } catch (error) {
      await this.#stop(entry)
      throw error
    }
  }

  async *#turn(entry, options) {
    const messages = options.messages ?? []
    const current = groups(messages)
    const tools = options.tools ?? []
    const system = systemText(options)
    const model = options.model
    const effort = mapEffort(options.reasoningEffort)
    const launch = this.#launchFacts({ system, tools, model, effort })

    const sessionKey = String(options.sessionId)
    let record = entry.record ?? this.store.get(sessionKey)
    let continuation
    if (entry.process?.parked !== undefined) {
      const seen = record?.seen ?? []
      const matched = matchPrefix(seen, current)
      const results = collectToolResults(messages, entry.process.parked)
      const complete = [...entry.process.parked].every((id) => results.has(id))
      if (complete && matched === seen.length) {
        continuation = results
      } else {
        await this.#stop(entry, 'the tool round no longer matches the history')
        // The parked agy turn cannot be resumed, and the saved transcript is
        // no longer a prefix of this history. Start over from the checkpoint.
        this.store.delete(sessionKey)
        record = undefined
      }
    }

    // A live process may only continue a history it has actually seen. An edit,
    // an undo or a model switch breaks that prefix and the process is retired.
    if (entry.process !== undefined) {
      const seen = record?.seen ?? []
      const matched = matchPrefix(seen, current)
      if (record === undefined || entry.process.session.ended || matched !== seen.length) {
        await this.#stop(entry, 'the history changed')
        continuation = undefined
      } else if (entry.process.launch !== launch && entry.process.parked === undefined) {
        await this.#stop(entry, 'launch settings changed')
        continuation = undefined
      }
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
    // The ACP transport never resumes a saved conversation: a new session is
    // blank, so the replay must cover the whole history.
    if (fresh && continuation === undefined && this.#transport() !== 'acp') {
      // Decide whether this history continues the saved Antigravity
      // conversation. Without a conversation id there is nothing to resume, so
      // the record is dropped and the whole history is replayed.
      if (record !== undefined) {
        const matched = matchPrefix(record.seen, current)
        if (matched === record.seen.length && typeof record.conversationId === 'string') {
          resume = record.conversationId
          // Start right after the last message agy saw so any context
          // republished since then travels with the new user input.
          start = matched === 0 ? 0 : current[matched - 1].end
          if (matched >= current.length) {
            // Nothing new to say: this is a retry of a finished turn. Regenerate
            // it in a new conversation rather than resuming a turn that replied.
            resume = undefined
            record = undefined
            this.store.delete(sessionKey)
          }
        } else {
          this.store.delete(sessionKey)
          record = undefined
        }
      }
      fresh = resume === undefined
    }

    if (entry.process === undefined) {
      try {
        await this.#start(entry, options, { system, tools, model, effort, resume })
      } catch (error) {
        if (resume === undefined) throw error
        // The saved conversation is not resumable (moved, pruned, or the id is
        // stale). Start a fresh one and replay the whole history.
        this.log?.debug?.('antigravity-agent: resume failed (%s); replaying from scratch', error?.message ?? error)
        this.store.delete(sessionKey)
        entry.record = undefined
        record = undefined
        // The retry opens a brand-new conversation: it has seen nothing, so the
        // replay must cover the whole history including the system blocks.
        resume = undefined
        fresh = true
        start = 0
        await this.#start(entry, options, { system, tools, model, effort, resume: undefined })
      }
    }
    const process = entry.process
    if (process === undefined) throw llmError('Antigravity session failed to start', 'START_FAILED')

    if (continuation !== undefined) {
      for (const [id, result] of continuation) {
        process.pending.resolve(id, await mcpResult(result, (attachment) => this.#readImage(attachment)))
      }
    } else {
      const content = await unseenContent(messages, fresh ? 0 : start, (attachment) => this.#readImage(attachment))
      if (content.length === 0) throw llmError('The request carries no message Antigravity can read.', 'EMPTY_PROMPT')
      // agy has no system-prompt flag: the runtime note and system text travel
      // prepended to the first message of a fresh conversation.
      const final = fresh
        ? [...this.#systemBlocks(system), ...content]
        : content
      // A rebuilt transcript can end on tool results rather than a user turn.
      // Say what to do instead of leaving agy waiting for a message.
      const last = messages[messages.length - 1]
      if (last !== undefined && last.role !== 'user') {
        final.push({ type: 'text', text: 'Continue the task from the conversation above.' })
      }
      process.session.begin(final)
    }

    const turn = new Turn({ tools, pending: process.pending, session: process.session })
    process.session.resetUsage()

    let completed = false
    let parked = false
    const seen = current.map((group) => ({
      role: group.role,
      hash: group.hash,
      ...(group.provider !== undefined ? { provider: group.provider } : {}),
    }))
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
      const iterator = process.session.read(options.signal, undefined, tools)
      while (true) {
        const step = await iterator.next()
        if (step.done === true) break
        for (const chunk of turn.push(step.value)) yield chunk
      }
      const outcome = process.session.outcome
      if (outcome?.kind === 'tools') {
        parked = true
        process.parked = new Set(turn.replyBlocks.filter((block) => block.type === 'tool-call').map((block) => block.id))
        this.#remember(entry, options, [...seen, replyGroup(turn.replyBlocks)], false)
      } else if (outcome?.kind === 'done') {
        this.#remember(entry, options, [...seen, replyGroup(turn.replyBlocks)], false)
      } else {
        throw llmError('Antigravity ended the turn without a result.', 'PROVIDER_ERROR')
      }
      completed = true
    } catch (error) {
      if (options.signal?.aborted === true || error?.name === 'AbortError') {
        // Keep what agy already owns; the next input continues from the last
        // user message instead of replaying the whole conversation.
        this.#remember(entry, options, seen, true)
        await this.#stop(entry, 'the turn was cancelled')
        throw abortError()
      }
      if (resume !== undefined) {
        // The resumed conversation failed; keeping its id would resume the
        // same failure forever. Drop the record and replay from scratch next
        // time instead.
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
        this.#remember(entry, options, seen, true)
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
    }
    entry.record = record
    this.store.set(id, record)
  }

  /** One-shot calls (titles, summaries) get their own ephemeral process. */
  async *#ephemeral(options) {
    const messages = options.messages ?? []
    const tools = []
    const system = systemText(options)
    const model = options.model
    const effort = mapEffort(options.reasoningEffort)
    const transport = this.#transport()
    const { child, stderrTail } = launchAgy({
      executable: this.#executable(),
      args: transport === 'acp' ? this.#acpArgs() : this.#args({ model, effort, conversation: undefined }),
      env: childEnv(undefined, this.#autoCompactOverride()),
      cwd: this.#cwd(),
      onStderr: (line) => this.log?.debug?.('antigravity-agent: %s', line),
    })
    const session =
      transport === 'acp'
        ? new AcpSession({
            child,
            stderrTail,
            cwd: this.#cwd(),
            tools: [],
            quiesceMs: this.#quiesceMs(),
            model: this.#acpModel(model),
            effort: acpEffort(effort),
            log: this.log,
            onContextWindow: (size) => this.catalog.setContextWindow(model, size),
          })
        : new AgySession({
            child,
            stderrTail,
            conversationId: undefined,
            tools: 0,
            quiesceMs: this.#quiesceMs(),
            log: this.log,
          })
    const pending = new PendingTools()
    const turn = new Turn({ tools, pending, session })
    try {
      const content = await unseenContent(messages, 0, (attachment) => this.#readImage(attachment))
      if (content.length === 0) throw llmError('The request carries no message Antigravity can read.', 'EMPTY_PROMPT')
      // A side call (title, summary) is a standalone task. The harness's prompt
      // is the instruction, prepended as agy has no system-prompt flag.
      const final = [...this.#systemBlocks(system), ...content]
      // A summary request often ends on an assistant message: the history is the
      // input and the system prompt is the instruction. Say so instead of
      // leaving a checkpoint that tells agy to wait for a user message.
      const last = messages[messages.length - 1]
      if (last !== undefined && last.role !== 'user') {
        final.push({ type: 'text', text: 'Follow the system instruction using the conversation above.' })
      }
      await withDeadline(session.ready, START_TIMEOUT_MS, 'Antigravity did not start within 30 seconds.')
      session.resetUsage()
      session.begin(final)
      const iterator = session.read(options.signal, undefined, tools)
      while (true) {
        const step = await iterator.next()
        if (step.done === true) break
        for (const chunk of turn.push(step.value)) yield chunk
      }
    } finally {
      await session.stop()
    }
  }

  async #readImage(attachment) {
    if (attachment === undefined || attachment === null) return undefined
    const attachments = this.ctx?.get?.('attachments')
    if (attachments === undefined || typeof attachments.readImage !== 'function') return undefined
    try {
      const stored = await attachments.readImage(attachment)
      return { mediaType: attachment.mediaType ?? stored?.ref?.mediaType ?? 'image/png', data: stored.data }
    } catch (error) {
      this.log?.debug?.('antigravity-agent: could not read image attachment: %s', error?.message ?? error)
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
    this.log?.debug?.('antigravity-agent: stopping Antigravity process (%s)', reason ?? 'no reason')
    process.pending.clear()
    await process.session.stop()
    await process.toolServer?.close()
  }
}
