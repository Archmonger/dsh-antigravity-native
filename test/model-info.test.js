import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AntigravityAdapter } from '../lib/adapter.js'

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-model-info-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const saved = {}
  for (const key of ['DSH_HOME', 'ANTIGRAVITY_GEMINI_DIR']) {
    saved[key] = process.env[key]
    t.after(() => {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    })
  }
  process.env.DSH_HOME = join(dir, 'dsh-home')
  process.env.ANTIGRAVITY_GEMINI_DIR = join(dir, 'gemini-home')
  return {
    dir,
    config: (transport) => ({
      executable: '/bin/true',
      transport,
      mcpConfigPath: join(dir, 'mcp_config.json'),
      models: [{ id: 'gemini-test', name: 'Gemini Test' }],
    }),
  }
}

test('resolveModel mirrors listModels image capability for the ACP transport', async (t) => {
  const { config } = sandbox(t)
  const adapter = new AntigravityAdapter({ config: config('acp'), ctx: { llm: {}, get: () => undefined } })
  t.after(() => adapter.dispose())
  const models = await adapter.listModels('antigravity-native')
  assert.ok(models.length > 0)
  for (const model of models) assert.deepEqual(model.inputModalities, ['text', 'image'])
  const resolved = await adapter.resolveModel('antigravity-native', 'gemini-test')
  assert.deepEqual(resolved.inputModalities, ['text', 'image'])
})

test('resolveModel mirrors listModels text-only capability for the stream-json transport', async (t) => {
  const { config } = sandbox(t)
  const adapter = new AntigravityAdapter({ config: config('stream-json'), ctx: { llm: {}, get: () => undefined } })
  t.after(() => adapter.dispose())
  const models = await adapter.listModels('antigravity-native')
  assert.ok(models.length > 0)
  for (const model of models) assert.deepEqual(model.inputModalities, ['text'])
  const resolved = await adapter.resolveModel('antigravity-native', 'gemini-test')
  assert.deepEqual(resolved.inputModalities, ['text'])
})
