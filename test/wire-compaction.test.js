/**
 * Offline wire probe: records the exact prompt list our adapter pushes to the
 * agent for a DSH surface rewrite (compaction checkpoint replacing a span).
 * This is the same path a Qwen4 -> Neon model switch takes, without any live
 * provider traffic.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AntigravityAdapter } from '../lib/adapter.js'

const FAKE_ACP = fileURLToPath(new URL('../scripts/fake-agy-acp.mjs', import.meta.url))
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (text) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  source: { kind: 'model', provider: 'antigravity-native' },
})

test('DSH compaction rewrite reaches the agent as checkpoint + new input, not the old span', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wire-compact-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const keys = [
    'DSH_HOME',
    'FAKE_ACP_STARTUPS',
    'FAKE_ACP_PROMPTS',
    'FAKE_ACP_STATE',
    'FAKE_ACP_TICK_MS',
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
  process.env.FAKE_ACP_STARTUPS = join(dir, 'startups.ndjson')
  process.env.FAKE_ACP_PROMPTS = join(dir, 'prompts.ndjson')
  process.env.FAKE_ACP_STATE = join(dir, 'state')
  process.env.FAKE_ACP_TICK_MS = '1'
  process.env.ANTIGRAVITY_GEMINI_DIR = join(dir, 'gemini-home')

  const adapter = new AntigravityAdapter({
    config: {
      executable: FAKE_ACP,
      transport: 'acp',
      mcpConfigPath: join(dir, 'mcp_config.json'),
      parkQuiesceMs: 120,
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    },
    ctx: { get: () => undefined },
  })
  t.after(() => adapter.dispose())

  async function drain(messages) {
    for await (const _chunk of adapter.stream({
      sessionId: 'wire-compaction-session',
      model: 'gemini-4-neon',
      messages,
      tools: [],
    })) {
      // drain
    }
  }

  await drain([user('old question that should disappear'), assistant('old answer that should disappear')])
  const prompts = () =>
    readFileSync(process.env.FAKE_ACP_PROMPTS, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line).prompt)

  // Simulate a compaction plugin's surfaceOp replace: the old span is gone and
  // replaced by a user-role checkpoint carrying producer source metadata.
  const checkpoint = {
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'compact-1' },
    content: [{ type: 'text', text: '<compacted-summary>The old work was summarized.</compacted-summary>' }],
  }
  await drain([checkpoint, user('new question after compaction')])

  const afterCompaction = JSON.stringify(prompts().at(-1))
  assert.match(afterCompaction, /The old work was summarized\./, 'the compaction checkpoint is sent')
  assert.match(afterCompaction, /new question after compaction/, 'the new user input is sent')
  assert.doesNotMatch(afterCompaction, /old question that should disappear/, 'the replaced span is not replayed')
  assert.doesNotMatch(afterCompaction, /old answer that should disappear/, 'the replaced answer is not replayed')
  const launches = readFileSync(process.env.FAKE_ACP_STARTUPS, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(launches.filter((entry) => entry.method === 'session/resume').length, 0, 'stale agy conversation was not resumed')
})
