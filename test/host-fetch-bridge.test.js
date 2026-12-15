/**
 * Offline wire harness for the host fetch bridge.
 *
 * No live Antigravity/Google traffic is used: a loopback fake upstream plays
 * the cloudcode endpoint and a patched host fetch (with AsyncLocalStorage like
 * a fetch-intercepting compression plugin) records exactly what the child
 * process pushed over the wire and under which host request context.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AntigravityAdapter } from '../lib/adapter.js'
import { childEnv } from '../lib/env.js'
import { captureHostContext, HostFetchBridge } from '../lib/host-fetch-bridge.js'

const FAKE_ACP = fileURLToPath(new URL('../scripts/fake-agy-acp.mjs', import.meta.url))

function upstreamServer(t) {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      requests.push({ method: req.method, url: req.url, headers: req.headers, body })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ echo: body })}\n\n`)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const baseUrl = `http://127.0.0.1:${address.port}`
      t.after(() => new Promise((done) => server.close(() => done())))
      resolve({ baseUrl, requests, server })
    })
  })
}

test('bridge forwards a POST through host fetch with captured async context', async (t) => {
  const upstream = await upstreamServer(t)
  const bridge = new HostFetchBridge({ upstream: upstream.baseUrl })
  t.after(() => bridge.close())
  await bridge.ensure()
  const als = new AsyncLocalStorage()
  const observed = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    observed.push({
      url: String(input),
      token: als.getStore(),
      body: init?.body === undefined ? undefined : Buffer.from(init.body).toString('utf8'),
    })
    return originalFetch(input, init)
  }
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  const route = await als.run({ sid: 'session-wire', purpose: 'chat' }, async () => {
    const captured = captureHostContext()
    return bridge.route(captured)
  })
  t.after(() => route.release())

  const payload = JSON.stringify({ request: { model: 'gemini-4-neon', contents: [{ role: 'user' }] } })
  const response = await fetch(`${route.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
    body: payload,
  })
  assert.equal(response.status, 200)
  assert.match(await response.text(), /data: \{/)
  assert.equal(upstream.requests.length, 1)
  assert.equal(upstream.requests[0].url, '/v1internal:streamGenerateContent?alt=sse')
  assert.equal(upstream.requests[0].body, payload)
  assert.equal(upstream.requests[0].headers.authorization, 'Bearer test-token')
  const forwarded = observed.filter((entry) => entry.url.startsWith(upstream.baseUrl))
  assert.equal(forwarded.length, 1)
  assert.equal(forwarded[0].url, `${upstream.baseUrl}/v1internal:streamGenerateContent?alt=sse`)
  assert.equal(forwarded[0].body, payload)
  assert.deepEqual(forwarded[0].token, { sid: 'session-wire', purpose: 'chat' })

  await als.run({ sid: 'session-next', purpose: 'chat' }, async () => {
    route.update(captureHostContext())
  })
  const second = await fetch(`${route.baseUrl}/echo`, { method: 'POST', body: 'again' })
  assert.equal(second.status, 200)
  assert.deepEqual(observed.filter((entry) => entry.url.startsWith(upstream.baseUrl)).at(-1).token, {
    sid: 'session-next',
    purpose: 'chat',
  })
  assert.match(await second.text(), /again/)
})

test('childEnv points the agent at a loopback fold-in endpoint and keeps no_proxy', () => {
  const previous = process.env.NO_PROXY
  process.env.NO_PROXY = 'example.test'
  try {
    const env = childEnv(undefined, undefined, undefined, { hostFetchUrl: 'http://127.0.0.1:3210/token' })
    assert.equal(env.CLOUD_CODE_URL, 'http://127.0.0.1:3210/token')
    assert.equal(env.NO_PROXY, 'example.test,127.0.0.1,localhost,::1')
    assert.equal(env.no_proxy, env.NO_PROXY)
    const direct = childEnv(undefined, undefined, undefined, {})
    assert.equal(direct.CLOUD_CODE_URL, process.env.CLOUD_CODE_URL)
  } finally {
    if (previous === undefined) delete process.env.NO_PROXY
    else process.env.NO_PROXY = previous
  }
})

test('end-to-end: fake agy model request is visible to host fetch interception', async (t) => {
  const upstream = await upstreamServer(t)
  const dir = mkdtempSync(join(tmpdir(), 'agy-wire-it-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const keys = [
    'DSH_HOME',
    'CLOUD_CODE_URL',
    'FAKE_ACP_STARTUPS',
    'FAKE_ACP_PROMPTS',
    'FAKE_ACP_STATE',
    'FAKE_ACP_TICK_MS',
    'FAKE_ACP_CLOUD_PROBE',
    'FAKE_ACP_CLOUD_PROBE_OUT',
    'ANTIGRAVITY_GEMINI_DIR',
  ]
  const saved = {}
  for (const key of keys) saved[key] = process.env[key]
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
  process.env.DSH_HOME = join(dir, 'dsh-home')
  process.env.CLOUD_CODE_URL = upstream.baseUrl
  process.env.FAKE_ACP_STARTUPS = join(dir, 'startups.ndjson')
  process.env.FAKE_ACP_PROMPTS = join(dir, 'prompts.ndjson')
  process.env.FAKE_ACP_STATE = join(dir, 'state')
  process.env.FAKE_ACP_TICK_MS = '1'
  process.env.FAKE_ACP_CLOUD_PROBE = '1'
  process.env.FAKE_ACP_CLOUD_PROBE_OUT = join(dir, 'probe.ndjson')
  process.env.ANTIGRAVITY_GEMINI_DIR = join(dir, 'gemini-home')

  const als = new AsyncLocalStorage()
  const observed = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    let body = init?.body
    if (url.includes('/v1internal:') && body !== undefined) {
      // Simulate a fetch-intercepting plugin rewriting the model request.
      const text = Buffer.from(body).toString('utf8').replace('wire probe', 'compressed-wire-probe')
      const parsed = JSON.parse(text)
      // Also simulate an injected hidden message (e.g. a bili nudge).
      parsed.request.hiddenNudge = 'Bili nudge: hidden reminder'
      body = JSON.stringify(parsed)
    }
    observed.push({ url, token: als.getStore(), body })
    return originalFetch(input, body === init?.body ? init : { ...init, body })
  }
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  const adapter = new AntigravityAdapter({
    config: {
      executable: FAKE_ACP,
      transport: 'acp',
      mcpConfigPath: join(dir, 'mcp_config.json'),
      parkQuiesceMs: 120,
      models: [{ id: 'gemini-test', name: 'Gemini Test' }],
    },
    ctx: { get: () => undefined },
  })
  t.after(() => adapter.dispose())

  await als.run({ sid: 'dsh-wire-session', purpose: 'chat' }, async () => {
    for await (const _chunk of adapter.stream({
      sessionId: 'wire-session-1',
      model: 'gemini-test',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'wire probe' }] }],
      tools: [],
    })) {
      // drain
    }
  })

  assert.ok(existsSync(process.env.FAKE_ACP_CLOUD_PROBE_OUT), 'fake agy recorded its request')
  const probe = JSON.parse(readFileSync(process.env.FAKE_ACP_CLOUD_PROBE_OUT, 'utf8').trim().split('\n')[0])
  assert.equal(probe.status, 200)
  assert.match(probe.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+$/, 'child received bridge route, not Google')
  assert.match(probe.response, /compressed-wire-probe/)
  assert.ok(upstream.requests.length >= 1, 'fake upstream received the request')
  assert.equal(upstream.requests.at(-1).url, '/v1internal:streamGenerateContent?alt=sse')
  assert.match(upstream.requests.at(-1).body, /compressed-wire-probe/, 'interceptor rewrite reached upstream')
  const reachingUpstream = JSON.parse(upstream.requests.at(-1).body)
  assert.equal(reachingUpstream.request.hiddenNudge, 'Bili nudge: hidden reminder')
  const seen = observed.find((entry) => entry.url.includes('/v1internal:streamGenerateContent'))
  assert.ok(seen, 'host fetch interceptor saw the agy cloudcode request')
  assert.deepEqual(seen.token, { sid: 'dsh-wire-session', purpose: 'chat' })
})
