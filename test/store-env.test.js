/** Unit tests for the environment helpers and the durable stores. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, chmodSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BILI_ANTIGRAVITY_UPSTREAM, childEnv, detectBiliOrigin, normalizeBiliOrigin, which, wrapBiliEnv } from '../lib/env.js'
import { RecordStore, loadCachedModels, saveCachedModels } from '../lib/store.js'

const HOME = mkdtempSync(join(tmpdir(), 'dsh-agy-env-'))
process.env.DSH_HOME = HOME

test('childEnv sets the socket only when given one', () => {
  const withSocket = childEnv('/tmp/x.sock')
  assert.equal(withSocket.DSH_ANTIGRAVITY_SOCKET, '/tmp/x.sock')
  const without = childEnv(undefined)
  assert.equal('DSH_ANTIGRAVITY_SOCKET' in without, false)
  // The rest of the environment is inherited untouched.
  assert.equal(withSocket.PATH, process.env.PATH)
})

test('childEnv passes the socket credential only alongside a socket', () => {
  const withToken = childEnv('/tmp/x.sock', undefined, 'secret')
  assert.equal(withToken.DSH_ANTIGRAVITY_SOCKET, '/tmp/x.sock')
  assert.equal(withToken.DSH_ANTIGRAVITY_TOKEN, 'secret')
  assert.equal('DSH_ANTIGRAVITY_TOKEN' in childEnv('/tmp/x.sock'), false)
  assert.equal('DSH_ANTIGRAVITY_TOKEN' in childEnv(undefined, undefined, 'secret'), false)
})

test('childEnv sets the auto-compact override only when given one', () => {
  delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE
  assert.equal(childEnv(undefined, '100%').AGY_CLI_AUTO_COMPACT_OVERRIDE, '100%')
  assert.equal(childEnv('/tmp/x.sock', '95%').AGY_CLI_AUTO_COMPACT_OVERRIDE, '95%', 'the socket and the override coexist')
  assert.equal('AGY_CLI_AUTO_COMPACT_OVERRIDE' in childEnv(undefined), false, 'unset means agy server default')
  assert.equal('AGY_CLI_AUTO_COMPACT_OVERRIDE' in childEnv(undefined, ''), false, 'empty means agy server default')
})

test('detectBiliOrigin prefers the proxy env and falls back to bili native state', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-bili-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = join(dir, 'billion-context')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, 'proxy-origin'), JSON.stringify({ origin: 'http://127.0.0.1:4321/' }))

  assert.equal(normalizeBiliOrigin('http://127.0.0.1:1234/path'), 'http://127.0.0.1:1234')
  assert.equal(normalizeBiliOrigin('file:///tmp/proxy'), undefined)
  assert.equal(
    detectBiliOrigin({ BILLION_CONTEXT_PROXY: 'http://127.0.0.1:1234/', XDG_STATE_HOME: dir }),
    'http://127.0.0.1:1234',
  )
  assert.equal(
    detectBiliOrigin({ BILLION_CONTEXT_NATIVE: 'dsh', XDG_STATE_HOME: dir }),
    'http://127.0.0.1:4321',
  )
  assert.equal(detectBiliOrigin({ XDG_STATE_HOME: dir }), undefined, 'only route when bili is active')
})

test('wrapBiliEnv routes agy like the bili launcher', () => {
  const env = { NO_PROXY: 'example.com' }
  wrapBiliEnv(env, 'http://127.0.0.1:18787/')
  assert.equal(env.CLOUD_CODE_URL, `http://127.0.0.1:18787/bili/${BILI_ANTIGRAVITY_UPSTREAM}`)
  assert.equal(env.BILLION_CONTEXT_PROXY, 'http://127.0.0.1:18787')
  assert.equal(env.NO_PROXY, 'example.com,localhost,127.0.0.1,::1')

  const pinned = { CLOUD_CODE_URL: 'https://example.invalid' }
  wrapBiliEnv(pinned, 'http://127.0.0.1:18787')
  assert.equal(pinned.CLOUD_CODE_URL, 'https://example.invalid', 'an explicit endpoint is not overridden')
  assert.equal('BILLION_CONTEXT_PROXY' in pinned, false)
})

test('childEnv applies bili routing only when an origin is passed', () => {
  const routed = childEnv(undefined, undefined, undefined, { biliOrigin: 'http://127.0.0.1:18787' })
  assert.equal(routed.CLOUD_CODE_URL, `http://127.0.0.1:18787/bili/${BILI_ANTIGRAVITY_UPSTREAM}`)
  const direct = childEnv(undefined, undefined, undefined, {})
  assert.equal(direct.CLOUD_CODE_URL ?? null, null)
})

test('which finds executables on PATH and rejects the rest', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-bin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, 'mytool')
  writeFileSync(script, '#!/bin/sh\nexit 0\n')
  chmodSync(script, 0o755)
  const found = which('mytool', { PATH: dir })
  assert.equal(found, script)
  assert.equal(which('missing-tool', { PATH: dir }), undefined)
  assert.equal(which(script), script, 'absolute paths are accepted when executable')
  const notExecutable = join(dir, 'plain')
  writeFileSync(notExecutable, 'data')
  assert.equal(which(notExecutable, { PATH: dir }), undefined)
})

test('RecordStore round-trips records and deletes', () => {
  const store = new RecordStore()
  store.set('s1', { conversationId: 'c1', seen: [{ role: 'user', hash: 'h' }], interrupted: false })
  store.set('s2', { conversationId: 'c2', seen: [], interrupted: true })
  store.close()
  const reopened = new RecordStore()
  assert.equal(reopened.get('s1').conversationId, 'c1')
  assert.equal(reopened.get('s2').interrupted, true)
  reopened.delete('s2')
  reopened.close()
  const third = new RecordStore()
  assert.equal(third.get('s1').conversationId, 'c1')
  assert.equal(third.get('s2'), undefined)
  third.close()
})

test('RecordStore merges with a sibling instance instead of clobbering', () => {
  const a = new RecordStore()
  a.set('shared', { conversationId: 'from-a', seen: [] })
  a.close()
  const b = new RecordStore()
  b.set('other', { conversationId: 'from-b', seen: [] })
  b.close()
  const merged = new RecordStore()
  assert.equal(merged.get('shared').conversationId, 'from-a')
  assert.equal(merged.get('other').conversationId, 'from-b')
  merged.close()
})

test('RecordStore ignores malformed and stale records', () => {
  const store = new RecordStore()
  store.close()
  writeFileSync(join(HOME, 'state', 'antigravity-agent', 'sessions.json'), JSON.stringify({
    version: 1,
    sessions: {
      good: { conversationId: 'c', seen: [{ role: 'user', hash: 'h' }], at: Date.now() },
      bad: { seen: [] },
      stale: { conversationId: 'c', seen: [], at: Date.now() - 40 * 24 * 60 * 60 * 1000 },
    },
  }))
  const reopened = new RecordStore()
  assert.equal(reopened.get('good').conversationId, 'c')
  assert.equal(reopened.get('bad'), undefined)
  assert.equal(reopened.get('stale'), undefined)
  reopened.close()
})

test('model cache round-trips and expires', (t) => {
  const models = [{ id: 'm1', name: 'M1' }]
  saveCachedModels(models)
  assert.deepEqual(loadCachedModels(), models)
  assert.equal(loadCachedModels(-1), undefined, 'a negative max age expires everything')
  t.after(() => rmSync(join(HOME, 'state', 'antigravity-agent'), { recursive: true, force: true }))
})
