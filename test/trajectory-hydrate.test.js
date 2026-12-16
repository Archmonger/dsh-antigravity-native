import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  HYDRATE_STEP_BYTES,
  contextBlocksToHydrationSteps,
  hydrateAgyConversationDb,
  waitForFile,
  waitForSqliteWalClear,
} from '../lib/trajectory-hydrate.js'

function makeDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-trajectory-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'conversation.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT);
    CREATE TABLE steps (
      idx INTEGER,
      step_type INTEGER,
      status INTEGER,
      has_subtrajectory INTEGER,
      metadata BLOB,
      step_payload BLOB,
      step_format INTEGER
    );
  `)
  db.prepare('INSERT INTO trajectory_meta (trajectory_id) VALUES (?)').run('trajectory-test')
  db.close()
  return dbPath
}

test('context blocks become alternating step-sized trajectory steps', () => {
  const big = `BEGIN-${'context '.repeat(60_000)}-END`
  const steps = contextBlocksToHydrationSteps(
    [
      { type: 'text', text: 'runtime note' },
      { type: 'text', text: big },
      { type: 'image', attachment: { name: 'ignored.png' } },
    ],
  )
  assert.equal(steps.length % 2, 0)
  const users = steps.filter((step) => step.kind === 'user-input')
  assert.ok(users.length >= 2)
  assert.ok(users.every((step) => Buffer.byteLength(step.text, 'utf8') <= HYDRATE_STEP_BYTES))
  assert.ok(users.map((step) => step.text).join('').includes('runtime note'))
  assert.ok(users.map((step) => step.text).join('').includes('BEGIN-'))
  assert.ok(users.map((step) => step.text).join('').includes('-END'))
  for (let index = 0; index < steps.length; index++) {
    assert.equal(steps[index].kind, index % 2 === 0 ? 'user-input' : 'planner-text')
  }
})

test('hydrateAgyConversationDb replaces steps with native user/planner rows', (t) => {
  const dbPath = makeDb(t)
  const steps = contextBlocksToHydrationSteps([{ type: 'text', text: 'seed this history' }])
  const result = hydrateAgyConversationDb({ dbPath, sessionId: 'conversation-1', steps })
  assert.equal(result.insertedRows, 2)
  const db = new DatabaseSync(dbPath)
  try {
    const rows = db.prepare('SELECT idx, step_type, status, step_payload FROM steps ORDER BY idx').all()
    assert.deepEqual(rows.map((row) => row.idx), [0, 1])
    assert.deepEqual(rows.map((row) => row.step_type), [14, 15])
    assert.deepEqual(rows.map((row) => row.status), [3, 3])
    assert.ok(rows.some((row) => Buffer.from(row.step_payload).includes('seed this history')))
  } finally {
    db.close()
  }
})

test('hydrateAgyConversationDb refuses a missing database', () => {
  assert.throws(
    () => hydrateAgyConversationDb({ dbPath: '/tmp/does-not-exist-agy.db', sessionId: 'x', steps: [{ kind: 'user-input', text: 'x' }] }),
    /does not exist/,
  )
})

test('wait helpers tolerate missing paths and complete immediately', async () => {
  assert.equal(await waitForFile('/tmp/no-such-agy-file-for-test'), false)
  await waitForSqliteWalClear('/tmp/no-such-agy-db-for-test', 10)
})
