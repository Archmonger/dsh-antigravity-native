/**
 * Antigravity Native provider for DeepSeek Harness.
 *
 * Registers one LLM route, `antigravity-native`, served by the user's own
 * Google Antigravity CLI (`agy`) in headless mode. The design
 * follows dsh-claude-agent: authentication and the model request stay inside
 * agy, while the harness keeps its own tools, history, compaction and UI.
 *
 * @module dsh-antigravity-native
 */

import { AntigravityAdapter, PROVIDER } from './lib/adapter.js'

export { Config } from './lib/config.js'

export const name = 'antigravity-native'
export const inject = ['llm']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - owning plugin context.
 * @param {object} [config] - the `antigravity-native` row's config.
 */
export function apply(ctx, config = {}) {
  const adapter = new AntigravityAdapter({ config, ctx, log: ctx.logger, wire: true })

  ctx.effect(() => {
    const registration = ctx.llm.registerAdapter([PROVIDER], adapter)
    // Discover models in the background so the picker is accurate without
    // delaying plugin activation or sending a prompt.
    adapter.catalog.warm()
    const llm = ctx.llm
    if (typeof llm.registerModelDiscovery === 'function') {
      llm.registerModelDiscovery(name, async () => {
        if (adapter.catalog.candidates().length === 0) await adapter.catalog.refresh()
        return adapter.catalog.candidates().map((model) => ({
          id: model.id,
          name: model.name,
          ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
        }))
      })
    }
    const offer = typeof llm.registerConfigurableProviders === 'function'
      ? llm.registerConfigurableProviders([{ provider: PROVIDER, displayName: 'Antigravity', settingsNs: name, settingsPath: [] }])
      : undefined
    return () => {
      offer?.withdraw?.()
      registration()
      return adapter.dispose()
    }
  }, 'antigravity-native: provider')
}

export default apply
