/**
 * The model catalog for the Antigravity provider.
 *
 * Unlike the Claude design there is no SDK initialization answer to ask, so
 * models come from, in order of preference:
 *
 * 1. the plugin's `models` config (the user declares what their `agy` accepts),
 * 2. a background probe that runs `agy models` and parses its `id<TAB>name`
 *    listing (the stream-json `init` event of agy 1.5.30 carries no models),
 * 3. the last catalog this plugin discovered (cached across restarts).
 *
 * A conservative fallback (the `auto` entry, which launches agy without a
 * `--model` flag so agy uses its own configured default) keeps the provider
 * selectable even when nothing is known yet.
 *
 * @module dsh-antigravity-agent/catalog
 */

import { spawn } from 'node:child_process'

import { loadCachedModels, saveCachedModels } from './store.js'

/**
 * The entry that means "whatever `agy` itself would pick": launching without
 * `--model`. agy rejects a literal `--model auto`, so the adapter omits the
 * flag for this id.
 */
const AUTO_MODEL = { id: 'auto', name: 'Auto (Antigravity)', contextWindow: 200_000, efforts: [], description: 'Let Antigravity choose the model.' }

/** Used until a probe or the config answers, so the provider is never unselectable. */
const FALLBACK = [AUTO_MODEL]

const PROBE_TIMEOUT_MS = 15_000

/** agy's reasoning effort levels, in canonical display order. */
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * Split a model id that bakes an effort level into itself: `agy models` lists
 * `gemini-4-neon-high` instead of a base model with an effort switch. The
 * catalog folds those variants back into one family entry — the adapter
 * launches the base id with `--effort` — so everything but the level is kept.
 */
function splitEffortSuffix(id) {
  const index = id.lastIndexOf('-')
  if (index <= 0) return undefined
  const level = id.slice(index + 1)
  return EFFORT_LEVELS.includes(level) ? { base: id.slice(0, index), level } : undefined
}

/** "Gemini 4 Neon (High)" → "Gemini 4 Neon": the family name drops the level. */
function stripEffortName(name) {
  const stripped = name.replace(/\s*\((?:None|Low|Medium|High|XHigh|Max)\)\s*$/i, '')
  return stripped.length > 0 ? stripped : name
}

/**
 * Fold the `agy models` lines into catalog entries: effort variants become
 * one family entry per base id with the levels in canonical order; ids
 * without an effort suffix (orchestrators, bare models) pass through.
 */
function collapseFamilies(listed) {
  const families = new Map()
  for (const model of listed) {
    const split = splitEffortSuffix(model.id)
    if (split === undefined) {
      if (!families.has(model.id)) families.set(model.id, { ...model, efforts: [] })
      continue
    }
    let family = families.get(split.base)
    if (family === undefined) {
      family = { id: split.base, name: stripEffortName(model.name), contextWindow: 200_000, efforts: [] }
      families.set(split.base, family)
    }
    if (!family.efforts.includes(split.level)) family.efforts.push(split.level)
  }
  return [...families.values()].map((family) => ({
    ...family,
    efforts: EFFORT_LEVELS.filter((level) => family.efforts.includes(level)),
  }))
}

/** Read one model entry from whatever shape the probe found. */
function parseModel(item) {
  if (typeof item === 'string') return { id: item, name: item, contextWindow: 200_000, efforts: [] }
  if (item === null || typeof item !== 'object') return undefined
  const id = item.id ?? item.value ?? item.model ?? item.name
  if (typeof id !== 'string' || id.length === 0 || id === 'default') return undefined
  return {
    id,
    name: item.displayName ?? item.label ?? item.name ?? id,
    ...(typeof item.description === 'string' ? { description: item.description } : {}),
    contextWindow: Number.isSafeInteger(item.contextWindow) && item.contextWindow > 0 ? item.contextWindow : 200_000,
    efforts: Array.isArray(item.efforts) ? [...item.efforts] : Array.isArray(item.supportedEffortLevels) ? [...item.supportedEffortLevels] : [],
  }
}

/** Parse one `agy models` stdout line: `id<TAB>display name`, or a bare id. */
function parseCliLine(line) {
  const trimmed = line.trim()
  if (trimmed.length === 0) return undefined
  const tab = trimmed.indexOf('\t')
  const id = (tab === -1 ? trimmed : trimmed.slice(0, tab)).trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return undefined
  const name = tab === -1 ? id : trimmed.slice(tab + 1).trim()
  return { id, name: name.length > 0 ? name : id, contextWindow: 200_000, efforts: [] }
}

export class ModelCatalog {
  /**
   * @param {{launch: () => {executable: string, env: Record<string, string>, cwd: string}, models?: () => any, log?: any, onChange?: () => void}} input
   */
  constructor({ launch, models, log, onChange }) {
    this.launch = launch
    this.modelsConfig = models
    this.log = log
    this.onChange = onChange
    /** Context windows learned from live agy usage reports (`size`), per model id. */
    this.knownSizes = new Map()
    const configured = this.#configured()
    this.models = configured ?? loadCachedModels() ?? FALLBACK
    this.probing = undefined
    this.error = undefined
    this.lastProbe = 0
  }

  #configured() {
    const raw = this.modelsConfig?.()
    if (!Array.isArray(raw) || raw.length === 0) return undefined
    const parsed = raw.map(parseModel).filter((model) => model !== undefined)
    if (parsed.length === 0) return undefined
    return this.#applyKnown(parsed)
  }

  /** Stamp live-reported context windows onto freshly built entries. */
  #applyKnown(models) {
    for (const model of models) {
      const size = this.knownSizes.get(model.id)
      if (size !== undefined && model.contextWindow !== size) model.contextWindow = size
    }
    return models
  }

  /**
   * Record the context window agy reported live for one model. The
   * `agy models` listing carries no window, so the first `usage_update` of a
   * session — which pairs the live occupancy (`used`) with the window
   * (`size`) — is the only source; the conservative 200k default holds until
   * then. Learned sizes survive re-probes and ride along in the model cache.
   */
  setContextWindow(id, size) {
    if (typeof id !== 'string' || id.length === 0) return false
    if (!Number.isSafeInteger(size) || size <= 0) return false
    this.knownSizes.set(id, size)
    let changed = false
    for (const model of this.models) {
      if (model.id === id && model.contextWindow !== size) {
        model.contextWindow = size
        changed = true
      }
    }
    if (changed) {
      saveCachedModels(this.models)
      this.onChange?.()
      this.log?.info?.('antigravity-agent: %s context window reported as %d tokens', id, size)
    }
    return changed
  }

  /** The catalog to advertise. Starts a background probe on first use. */
  list() {
    const configured = this.#configured()
    if (configured !== undefined) this.models = configured
    if (this.probing === undefined && Date.now() - this.lastProbe > 60_000) this.warm()
    return this.models
  }

  /** Metadata for one model, probing when it is not known yet. */
  async get(id) {
    let known = this.models.find((model) => model.id === id)
    if (known === undefined && this.probing !== undefined) {
      await Promise.race([this.probing, new Promise((resolve) => setTimeout(resolve, 8_000).unref?.())])
      known = this.models.find((model) => model.id === id)
    }
    return known ?? { id, name: id, contextWindow: this.knownSizes.get(id) ?? 200_000, efforts: [] }
  }

  /** Start a probe unless one is running. */
  warm() {
    this.refresh().catch((error) => {
      this.error = error
      this.log?.debug?.('antigravity-agent: model probe failed: %s', error?.message ?? error)
    })
  }

  /** Probe once; concurrent callers share the attempt. */
  refresh() {
    if (this.probing !== undefined) return this.probing
    this.probing = this
      .#probe()
      .finally(() => {
        this.probing = undefined
        this.lastProbe = Date.now()
      })
    return this.probing
  }

  /**
   * Ask the CLI what it offers: `agy models` prints one `id<TAB>display name`
   * line per model. The stream-json `init` event of agy 1.5.30 carries no
   * model list, so the CLI listing is the discovery source. A probe that
   * fails or lists nothing keeps the previous catalog; the config `models`
   * remains the reliable declaration.
   *
   * Effort variants (`-low` … `-max` id suffixes) fold into one family entry
   * per base model; the picker's native effort selector supplies the level.
   */
  async #probe() {
    let listed
    try {
      listed = await this.#listCli()
    } catch (error) {
      this.error = error
      this.log?.debug?.('antigravity-agent: model probe failed: %s', error?.message ?? error)
      return this.models
    }
    if (listed.length === 0) {
      this.log?.info?.('antigravity-agent: `agy models` listed nothing; keeping the current catalog')
      return this.models
    }
    const models = [AUTO_MODEL, ...collapseFamilies(listed).filter((model) => model.id !== AUTO_MODEL.id)]
    this.#applyKnown(models)
    this.models = models
    this.error = undefined
    saveCachedModels(models)
    this.onChange?.()
    this.log?.info?.('antigravity-agent: %d models', models.length)
    return models
  }

  /** Run `agy models` once and parse its stdout listing. */
  #listCli() {
    const { executable, env, cwd } = this.launch()
    return new Promise((resolve, reject) => {
      const child = spawn(executable, ['models'], { env, cwd, stdio: ['ignore', 'pipe', 'ignore'] })
      let out = ''
      const timeout = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`agy models did not finish within ${PROBE_TIMEOUT_MS / 1000} seconds.`))
      }, PROBE_TIMEOUT_MS)
      timeout.unref?.()
      child.once('error', (error) => {
        clearTimeout(timeout)
        reject(error)
      })
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        out += chunk
      })
      child.once('close', (code) => {
        clearTimeout(timeout)
        if (code !== 0) return reject(new Error(`agy models exited with code ${String(code)}.`))
        resolve(out.split('\n').map(parseCliLine).filter((model) => model !== undefined))
      })
    })
  }
}
