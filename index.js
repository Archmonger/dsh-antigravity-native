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
    return () => {
      registration()
      return adapter.dispose()
    }
  }, 'antigravity-native: provider')
}

export default apply
