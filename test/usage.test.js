/** Unit tests for Antigravity CLI usage parsing, caching, and route handling. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createUsageReader, parseAgyUsage, registerUsageRoute, USAGE_ROUTE } from '../lib/usage.js'

const SAMPLE_PAYLOAD = {
  conversation_id: '',
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini Neon, Gemini Helium',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.9413139820098877,
              reset_time: '2026-12-31T02:47:34Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.7652560472488403,
              reset_time: '2026-12-24T07:47:34Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.5, reset_time: '2026-12-24T05:00:00Z' },
          ],
        },
      ],
    },
  },
}

test('parseAgyUsage converts remaining_fraction into used percentages and picks Gemini primary windows', () => {
  const parsed = parseAgyUsage(JSON.stringify(SAMPLE_PAYLOAD))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.windows.fiveHour.percent, 23.5)
  assert.equal(parsed.windows.fiveHour.resetsAt, '2026-12-24T07:47:34Z')
  assert.equal(parsed.windows.weekly.percent, 5.9)
  assert.equal(parsed.windows.weekly.resetsAt, '2026-12-31T02:47:34Z')
  assert.equal(parsed.groups.length, 2)
  assert.equal(parsed.groups[1].name, 'Claude and GPT models')
  assert.equal(parsed.groups[1].buckets[0].percent, 0)
  assert.equal(parsed.groups[1].buckets[0].resetsAt, null)
  assert.equal(parsed.groups[1].buckets[1].percent, 50)
})

test('parseAgyUsage clamps out-of-range remaining fractions and rejects bad payloads', () => {
  const clamped = parseAgyUsage({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 1.2 },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: -0.1 },
            ],
          },
        ],
      },
    },
  })
  assert.equal(clamped.ok, true)
  assert.equal(clamped.windows.fiveHour.percent, 0)
  assert.equal(clamped.windows.weekly.percent, 100)

  assert.equal(parseAgyUsage('not json').ok, false)
  assert.equal(parseAgyUsage({ status: 'ERROR' }).ok, false)
  assert.equal(parseAgyUsage({ status: 'SUCCESS', command: { data: { groups: [] } } }).ok, false)
})

test('createUsageReader caches readings, shares inflight calls, and handles failures gracefully', async () => {
  let calls = 0
  let clock = 1000
  let shouldFail = false
  const reader = createUsageReader({
    executable: () => 'agy',
    minIntervalMs: 30_000,
    now: () => clock,
    run: async () => {
      calls += 1
      if (shouldFail) throw new Error('agy exited 1')
      return JSON.stringify(SAMPLE_PAYLOAD)
    },
  })

  const [a, b] = await Promise.all([reader.ensureFresh(false), reader.ensureFresh(false)])
  assert.equal(calls, 1)
  assert.equal(a.ok, true)
  assert.equal(b.windows.fiveHour.percent, 23.5)

  clock += 10_000
  const cached = await reader.ensureFresh(false)
  assert.equal(calls, 1)
  assert.equal(cached.fetchedAtMs, 1000)

  const forced = await reader.ensureFresh(true)
  assert.equal(calls, 2)
  assert.equal(forced.fetchedAtMs, 11_000)

  clock += 31_000
  shouldFail = true
  const failed = await reader.ensureFresh(false)
  assert.equal(calls, 3)
  assert.equal(failed.ok, false)
  assert.match(failed.message, /agy exited 1/)
})

test('registerUsageRoute serves normalized usage JSON with refresh=1 support', async () => {
  let registered
  let disposed = false
  let calls = 0
  const reader = createUsageReader({
    executable: () => 'agy',
    minIntervalMs: 60_000,
    now: () => 5000,
    run: async () => {
      calls += 1
      return JSON.stringify(SAMPLE_PAYLOAD)
    },
  })
  const server = {
    register(entry) {
      registered = entry
      return () => { disposed = true }
    },
  }
  const cleanups = []
  const ctx = {
    inject(_deps, fn) {
      fn({
        get: (name) => (name === 'webServer' ? server : undefined),
        effect: (fn) => cleanups.push(fn()),
      })
    },
  }

  registerUsageRoute(ctx, reader, 'antigravity-native')
  assert.equal(registered.kind, 'exact')
  assert.equal(registered.path, USAGE_ROUTE)

  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(k, v) { this.headers[k.toLowerCase()] = v },
    end(chunk) { if (chunk !== undefined) this.body = String(chunk) },
  }
  await registered.handler({ method: 'GET', url: `${USAGE_ROUTE}?refresh=1` }, res)
  assert.equal(res.statusCode, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.provider, 'antigravity-native')
  assert.equal(payload.snapshot.ok, true)
  assert.equal(payload.snapshot.windows.fiveHour.percent, 23.5)
  assert.ok(calls >= 1)

  for (const cleanup of cleanups) cleanup?.()
  assert.equal(disposed, true)
})
