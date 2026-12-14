/**
 * Unit tests of the model catalog: the fallback entry, config declarations,
 * `agy models` CLI discovery, junk-line skipping, probe-failure resilience and
 * the cross-restart cache.
 *
 * @module dsh-antigravity-agent/test/catalog
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const cachePath = (dir) => join(dir, 'state', 'antigravity-agent', 'models.json')

test('the fallback keeps the provider selectable with one auto entry', (t) => {
  const dir = sandbox(t)
  const catalog = new ModelCatalog({ launch: () => ({ executable: FAKE_AGY, env: process.env, cwd: dir }), models: () => undefined })
  assert.deepEqual(catalog.models.map((model) => model.id), ['auto'])
  assert.equal(catalog.models[0].name, 'Auto (Antigravity)')
})

test('discovery via `agy models` replaces the fallback and is cached', async (t) => {
  const dir = sandbox(t)
  const launch = () => ({ executable: FAKE_AGY, env: process.env, cwd: dir })
  const catalog = new ModelCatalog({ launch, models: () => undefined })
  const models = await catalog.refresh()
  assert.deepEqual(models.map((model) => model.id), ['auto', 'gemini-test-medium', 'gemini-test-high'])
  assert.equal(models[1].name, 'Gemini Test (Medium)')
  const cached = JSON.parse(readFileSync(cachePath(dir), 'utf8'))
  assert.equal(cached.version, 1)
  assert.deepEqual(cached.models.map((model) => model.id), ['auto', 'gemini-test-medium', 'gemini-test-high'])

  // The cache is the offline fallback: a catalog with a dead executable still loads it.
  const offline = new ModelCatalog({ launch: () => ({ executable: '/nonexistent/agy', env: process.env, cwd: dir }), models: () => undefined })
  assert.deepEqual(offline.models.map((model) => model.id), ['auto', 'gemini-test-medium', 'gemini-test-high'])
})

test('a configured models list wins over discovery', async (t) => {
  const dir = sandbox(t)
  const catalog = new ModelCatalog({
    launch: () => ({ executable: FAKE_AGY, env: process.env, cwd: dir }),
    models: () => [{ id: 'declared', name: 'Declared' }],
  })
  assert.deepEqual(catalog.list().map((model) => model.id), ['declared'])
  await catalog.refresh()
  assert.deepEqual(catalog.list().map((model) => model.id), ['declared'], 'config still wins after a probe')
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