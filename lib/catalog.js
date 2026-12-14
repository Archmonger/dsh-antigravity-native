/**
 * The model catalog for the Antigravity provider.
 *
 * Unlike the Claude design there is no SDK initialization answer to ask, so
 * models come from, in order of preference:
 *
 * 1. the plugin's `models` config (the user declares what their `agy` accepts),
 * 2. a background probe that reads the `init` event of a headless `agy`,
 * 3. the last catalog this plugin discovered (cached across restarts).
 *
 * A conservative fallback keeps the provider selectable even when nothing is
 * known yet; the live spike is what turns the probe into a real discovery.
 *
 * @module dsh-antigravity-agent/catalog
 */

import { loadCachedModels, saveCachedModels } from './store.js'
import { launchAgy } from './session.js'

/** Used until a probe or the config answers, so the provider is never unselectable. */
const FALLBACK = [
  { id: 'auto', name: 'Auto (Antigravity)', contextWindow: 200_000, efforts: [], description: 'Let Antigravity choose the model.' },
]

const PROBE_TIMEOUT_MS = 15_000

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

/** Find the model list inside a parsed init event, whichever field holds it. */
function modelsFromInit(event) {
  for (const key of ['models', 'available_models', 'availableModels']) {
    if (Array.isArray(event?.[key])) return event[key]
  }
  if (Array.isArray(event?.capabilities?.models)) return event.capabilities.models
  return undefined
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
    return parsed.length > 0 ? parsed : undefined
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
    return known ?? { id, name: id, contextWindow: 200_000, efforts: [] }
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
   * Ask a headless `agy` what it offers.
   *
   * The probe starts Antigravity in stream-json mode and reads its first
   * event. Builds that report no model list keep the previous catalog; the
   * config `models` remains the reliable declaration.
   */
  async #probe() {
    const { executable, env, cwd } = this.launch()
    const { child, stderrTail } = launchAgy({
      executable,
      args: ['--input-format', 'stream-json', '--output-format', 'stream-json'],
      env,
      cwd,
    })
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`agy did not start within ${PROBE_TIMEOUT_MS / 1000} seconds. ${stderrTail()}`)), PROBE_TIMEOUT_MS).unref?.(),
    )
    try {
      const event = await Promise.race([
        new Promise((resolve, reject) => {
          const onExit = (code) => reject(new Error(`agy exited (code ${String(code)}) during the model probe. ${stderrTail()}`))
          child.once('exit', onExit)
          child.stdout.setEncoding('utf8')
          let buffer = ''
          child.stdout.on('data', (chunk) => {
            buffer += chunk
            const newline = buffer.indexOf('\n')
            if (newline === -1) return
            try {
              resolve(JSON.parse(buffer.slice(0, newline)))
            } catch {
              reject(new Error('agy sent a non-JSON line during the model probe.'))
            }
          })
          child.stdout.once('end', () => reject(new Error('agy closed stdout during the model probe.')))
        }),
        timeout,
      ])
      const found = modelsFromInit(event)
      if (found === undefined) {
        this.log?.info?.('antigravity-agent: the init event carries no model list; keeping the current catalog')
        return this.models
      }
      const models = found.map(parseModel).filter((model) => model !== undefined)
      if (models.length === 0) throw new Error('agy reported no models for this login')
      this.models = models
      this.error = undefined
      saveCachedModels(models)
      this.onChange?.()
      this.log?.info?.('antigravity-agent: %d models', models.length)
      return models
    } finally {
      try {
        child.stdin.end()
      } catch {
        // Already gone.
      }
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, 5_000).unref?.()
    }
  }
}