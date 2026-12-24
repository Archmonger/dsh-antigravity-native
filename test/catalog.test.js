/**
 * Unit tests of the model catalog: the fallback entry, config declarations,
 * `agy models` CLI discovery, junk-line skipping, probe-failure resilience and
 * the cross-restart cache.
 *
 * @module dsh-antigravity-native/test/catalog
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ModelCatalog } from '../lib/catalog.js'

const FAKE_AGY = fileURLToPath(new URL('../scripts/fake-agy.mjs', import.meta.url))

/** One scratch DSH_HOME per test so the model cache never leaks between them. */
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-catalog-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(() => {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  })
  return dir
}

const cachePath = (dir) => join(dir, 'state', 'antigravity-native', 'models.json')

test('the fallback keeps the provider selectable with one auto entry', (t) => {
  const dir = sandbox(t)
  const catalog = new ModelCatalog({ launch: () => ({ executable: FAKE_AGY, env: process.env, cwd: dir }), models: () => undefined })
  assert.deepEqual(catalog.models.map((model) => model.id), ['auto'])
  assert.equal(catalog.models[0].name, 'Auto (Antigravity)')
  assert.equal(catalog.models[0].contextWindow, 1_048_576, 'auto has the default Gemini window')
})

test('discovery folds effort variants into one family, replaces the fallback and is cached', async (t) => {
  const dir = sandbox(t)
  const launch = () => ({ executable: FAKE_AGY, env: process.env, cwd: dir })
  const catalog = new ModelCatalog({ launch, models: () => undefined })
  const models = await catalog.refresh()
  assert.deepEqual(models.map((model) => model.id), ['auto', 'gemini-test'])
  assert.equal(models[1].name, 'Gemini Test', 'the family name drops the effort level')
  assert.deepEqual(models[1].efforts, ['medium', 'high'], 'efforts keep the canonical order')
  const cached = JSON.parse(readFileSync(cachePath(dir), 'utf8'))
  assert.equal(cached.version, 1)
  assert.deepEqual(cached.models.map((model) => model.id), ['auto', 'gemini-test'])

  // The cache is the offline fallback: a catalog with a dead executable still loads it.
  const offline = new ModelCatalog({ launch: () => ({ executable: '/nonexistent/agy', env: process.env, cwd: dir }), models: () => undefined })
  assert.deepEqual(offline.models.map((model) => model.id), ['auto', 'gemini-test'])
})

test('ids without an effort suffix stay standalone entries', async (t) => {
  const dir = sandbox(t)
  const fake = join(dir, 'fake-models.sh')
  writeFileSync(
    fake,
    '#!/bin/sh\nprintf "gemini-pro-orchestrator-neon\\tOrchestrator (Neon)\\nclaude-opus-5-5-high\\tClaude Opus 5.5 (High)\\nclaude-opus-5-5-low\\tClaude Opus 5.5 (Low)\\ngemini-4-carbon-medium\\tGemini 4 Carbon (Medium)\\n"\n',
  )
  chmodSync(fake, 0o755)
  const catalog = new ModelCatalog({ launch: () => ({ executable: fake, env: process.env, cwd: dir }), models: () => undefined })
  const models = await catalog.refresh()
  assert.deepEqual(
    models.map((model) => ({ id: model.id, name: model.name, efforts: model.efforts })),
    [
      { id: 'auto', name: 'Auto (Antigravity)', efforts: [] },
      { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', efforts: [] },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'high'] },
      { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['medium'] },
    ],
  )
})

test('a non-empty models list is an exact allowlist; discovery still reports every candidate', async (t) => {
  const dir = sandbox(t)
  const catalog = new ModelCatalog({
    launch: () => ({ executable: FAKE_AGY, env: process.env, cwd: dir }),
    models: () => [{ id: 'declared', name: 'Declared' }],
  })
  assert.deepEqual(catalog.list().map((model) => model.id), ['auto', 'declared'])
  await catalog.refresh()
  assert.deepEqual(
    catalog.list().map((model) => model.id),
    ['auto', 'declared'],
    'discovered models stay out of the picker while an allowlist is set',
  )
  assert.ok(
    catalog.candidates().some((model) => model.id === 'gemini-test'),
    'the settings card can still list every discovered model to re-enable it',
  )
})

test('an unset models list offers every discovered model', async (t) => {
  const dir = sandbox(t)
  const catalog = new ModelCatalog({ launch: () => ({ executable: FAKE_AGY, env: process.env, cwd: dir }), models: () => undefined })
  await catalog.refresh()
  assert.deepEqual(catalog.list().map((model) => model.id), ['auto', 'gemini-test'])
})

test('a failed probe keeps the current catalog', async (t) => {
  const dir = sandbox(t)
  const catalog = new ModelCatalog({ launch: () => ({ executable: '/bin/false', env: process.env, cwd: dir }), models: () => undefined })
  const before = catalog.models
  const models = await catalog.refresh()
  assert.equal(models, before, 'the fallback survives a failing `agy models`')
})

test('non-model lines from `agy models` are skipped', async (t) => {
  const dir = sandbox(t)
  const fake = join(dir, 'fake-models.sh')
  writeFileSync(fake, '#!/bin/sh\nprintf "warning: something odd\\n\\ngemini-x\\tGemini X\\nGemini 4 Neon (High)\\n"\n')
  chmodSync(fake, 0o755)
  const catalog = new ModelCatalog({ launch: () => ({ executable: fake, env: process.env, cwd: dir }), models: () => undefined })
  const models = await catalog.refresh()
  assert.deepEqual(models.map((model) => model.id), ['auto', 'gemini-x'])
  assert.equal(models[1].name, 'Gemini X')
})

test('setContextWindow stamps entries, survives a re-probe, and feeds unknown ids', async (t) => {
  const dir = sandbox(t)
  const launch = () => ({ executable: FAKE_AGY, env: process.env, cwd: dir })
  const catalog = new ModelCatalog({ launch, models: () => undefined })
  await catalog.refresh()
  assert.equal(catalog.models.find((model) => model.id === 'gemini-test').contextWindow, 1_048_576)
  assert.equal(catalog.setContextWindow('gemini-test', 1_048_576), true)
  assert.equal(catalog.models.find((model) => model.id === 'gemini-test').contextWindow, 1_048_576)
  const cached = JSON.parse(readFileSync(cachePath(dir), 'utf8'))
  assert.equal(cached.models.find((model) => model.id === 'gemini-test').contextWindow, 1_048_576, 'the learned window rides the cache')
  // A re-probe rebuilds entries from the CLI listing (which carries no
  // window); the learned size must survive.
  await catalog.refresh()
  assert.equal(catalog.models.find((model) => model.id === 'gemini-test').contextWindow, 1_048_576, 'the learned window survives a re-probe')
  // Unknown ids get the learned size through get().
  assert.equal((await catalog.get('some-other-model')).contextWindow, 1_048_576)
  catalog.setContextWindow('some-other-model', 32_768)
  assert.equal((await catalog.get('some-other-model')).contextWindow, 32_768)
  // Junk sizes and ids are rejected without touching the entry.
  assert.equal(catalog.setContextWindow('gemini-test', 0), false)
  assert.equal(catalog.setContextWindow('', 100), false)
  assert.equal(catalog.models.find((model) => model.id === 'gemini-test').contextWindow, 1_048_576)
})

test('model families start with their real context windows, not a 200k placeholder', async (t) => {
  const dir = sandbox(t)
  const fake = join(dir, 'fake-models.sh')
  writeFileSync(
    fake,
    '#!/bin/sh\nprintf "gemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-4-carbon-high\\tGemini 4 Carbon (High)\\nclaude-opus-5-5-high\\tClaude Opus 5.5 (High)\\nclaude-sonnet-5-5-high\\tClaude Sonnet 5.5 (High)\\n"\n',
  )
  chmodSync(fake, 0o755)
  const catalog = new ModelCatalog({ launch: () => ({ executable: fake, env: process.env, cwd: dir }), models: () => undefined })
  const models = await catalog.refresh()
  const windowOf = (id) => models.find((model) => model.id === id).contextWindow
  assert.equal(windowOf('gemini-4-neon'), 1_048_576)
  assert.equal(windowOf('gemini-4-carbon'), 1_048_576)
  assert.equal(windowOf('claude-opus-5-5'), 1_000_000)
  assert.equal(windowOf('claude-sonnet-5-5'), 1_000_000)
})

test('legacy cached 200k placeholders are rewritten to family defaults on load', (t) => {
  const dir = sandbox(t)
  const cacheDir = join(dir, 'state', 'antigravity-native')
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(
    cachePath(dir),
    JSON.stringify({
      version: 1,
      at: Date.now(),
      models: [
        { id: 'auto', name: 'Auto (Antigravity)', contextWindow: 200_000, efforts: [], description: 'Let Antigravity choose the model.' },
        { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', contextWindow: 200_000, efforts: ['medium', 'high', 'low'] },
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', contextWindow: 200_000, efforts: ['low', 'medium', 'high'] },
      ],
    }),
  )
  const catalog = new ModelCatalog({ launch: () => ({ executable: FAKE_AGY, env: process.env, cwd: dir }), models: () => undefined })
  assert.equal(catalog.models.find((model) => model.id === 'auto').contextWindow, 1_048_576)
  assert.equal(catalog.models.find((model) => model.id === 'gemini-4-carbon').contextWindow, 1_048_576)
  assert.equal(catalog.models.find((model) => model.id === 'claude-opus-5-5').contextWindow, 1_000_000)
})

test('effort-suffixed ids resolve their base family window and learn onto it', async (t) => {
  const dir = sandbox(t)
  const fake = join(dir, 'fake-models.sh')
  writeFileSync(fake, '#!/bin/sh\nprintf "gemini-4-carbon-high\\tGemini 4 Carbon (High)\\n"\n')
  chmodSync(fake, 0o755)
  const catalog = new ModelCatalog({ launch: () => ({ executable: fake, env: process.env, cwd: dir }), models: () => undefined })
  await catalog.refresh()
  assert.equal((await catalog.get('gemini-4-carbon-high')).contextWindow, 1_048_576)
  assert.equal(catalog.setContextWindow('gemini-4-carbon-high', 500_000), true)
  assert.equal(catalog.models.find((model) => model.id === 'gemini-4-carbon').contextWindow, 500_000)
  assert.equal((await catalog.get('gemini-4-carbon-high')).contextWindow, 500_000)
})

test('an explicit configured contextWindow wins over the default and live reports', async (t) => {
  const dir = sandbox(t)
  const catalog = new ModelCatalog({
    launch: () => ({ executable: FAKE_AGY, env: process.env, cwd: dir }),
    models: () => [{ id: 'claude-opus-5-5', contextWindow: 123_456 }],
  })
  await catalog.refresh()
  assert.equal(catalog.models.find((model) => model.id === 'claude-opus-5-5').contextWindow, 123_456)
  catalog.setContextWindow('claude-opus-5-5', 1_000_000)
  assert.equal(catalog.models.find((model) => model.id === 'claude-opus-5-5').contextWindow, 123_456)
  await catalog.refresh()
  assert.equal(catalog.models.find((model) => model.id === 'claude-opus-5-5').contextWindow, 123_456)
})

test('maxContextWindow caps discovered and learned windows', async (t) => {
  const dir = sandbox(t)
  const catalog = new ModelCatalog({
    launch: () => ({ executable: FAKE_AGY, env: process.env, cwd: dir }),
    maxContextWindow: 500_000,
  })
  await catalog.refresh()
  for (const model of catalog.models) assert.equal(model.contextWindow, 500_000, `${model.id} is capped`)
  catalog.setContextWindow('gemini-test', 1_048_576)
  assert.equal(catalog.models.find((model) => model.id === 'gemini-test').contextWindow, 500_000)
  assert.equal((await catalog.get('gemini-test-high')).contextWindow, 500_000)
  assert.equal(catalog.knownSizes.get('gemini-test'), 1_048_576, 'the raw learned size is retained')
})
