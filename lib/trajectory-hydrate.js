import crypto from 'node:crypto'
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { splitTextByBytes } from './history.js'

/**
 * Seed an already-created agy conversation SQLite trajectory with prior DSH
 * context, without asking the model to acknowledge each chunk. The step
 * encoding mirrors agy's native trajectory schema; when the schema is
 * unavailable the caller falls back to the acknowledged replay path.
 *
 * The protobuf step encoding follows dsh-agy-native (MIT, Copyright (c) 2026
 * dsh-agy-native contributors), adapted to this plugin's text-only history.
 */
export const HYDRATE_STEP_BYTES = 160_000

const GEMINI_DUMMY_THOUGHT_SIGNATURE = 'skip_thought_signature_validator'
const AGY_STEP_TYPE_USER_INPUT = 14
const AGY_STEP_TYPE_PLANNER_RESPONSE = 15
const AGY_STEP_STATUS_DONE = 3
const AGY_SOURCE_MODEL = 2
const AGY_SOURCE_USER = 4

function encodeVarint(value) {
  let v = typeof value === 'bigint' ? value : BigInt(Math.max(0, Math.trunc(value)))
  const out = []
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
  return Buffer.from(out)
}

function pbVarint(fieldNumber, value) {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 0), encodeVarint(value)])
}

function pbBytes(fieldNumber, payload) {
  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 2), encodeVarint(buf.byteLength), buf])
}

function encodeTimestamp(epochSeconds, nanos = 1_000_000) {
  return Buffer.concat([pbVarint(1, epochSeconds), pbVarint(2, nanos)])
}

function encodeStepMetadata({ trajectoryId, sessionId, stepIndex, source, executionId, epochSeconds }) {
  const stepRef = Buffer.concat([
    pbBytes(1, trajectoryId),
    pbVarint(2, stepIndex),
    pbBytes(4, sessionId),
  ])
  return Buffer.concat([
    pbBytes(1, encodeTimestamp(epochSeconds)),
    pbVarint(3, source),
    pbBytes(12, executionId),
    pbBytes(20, stepRef),
    pbBytes(35, crypto.randomUUID().replace(/-/g, '')),
  ])
}

/**
 * Turn flat context blocks into alternating user/planner trajectory steps.
 * All content is preserved in the user steps; agy has no separate system or
 * tool-history restore requirement for a text-seeded conversation.
 */
export function contextBlocksToHydrationSteps(blocks, maxStepBytes = HYDRATE_STEP_BYTES) {
  const texts = []
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) texts.push(block.text)
  }
  if (texts.length === 0) return []
  const chunks = splitTextByBytes(texts.join('\n\n'), maxStepBytes)
  const steps = []
  for (const chunk of chunks) {
    steps.push({ kind: 'user-input', text: chunk })
    steps.push({ kind: 'planner-text', text: '[Prior conversation context acknowledged.]' })
  }
  return steps
}

export function hydrateAgyConversationDb({ dbPath, sessionId, steps, now = Date.now() }) {
  if (!Array.isArray(steps) || steps.length === 0) return { insertedRows: 0 }
  if (!fs.existsSync(dbPath)) throw new Error(`agy session database does not exist: ${dbPath}`)
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 3000;')
    const metaRow = db.prepare('SELECT trajectory_id FROM trajectory_meta LIMIT 1').get()
    const trajectoryId = metaRow?.trajectory_id || crypto.randomUUID()
    const baseEpoch = Math.max(1, Math.floor(now / 1000) - steps.length * 2 - 5)
    const insertStmt = db.prepare(
      'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format) VALUES (?, ?, ?, 0, ?, ?, 0)',
    )
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('DELETE FROM steps')
      let rowIdx = 0
      let executionId = crypto.randomUUID()
      for (const step of steps) {
        const epochSeconds = baseEpoch + rowIdx
        if (step.kind === 'user-input') {
          executionId = crypto.randomUUID()
          const meta = encodeStepMetadata({
            trajectoryId,
            sessionId,
            stepIndex: rowIdx,
            source: AGY_SOURCE_USER,
            executionId,
            epochSeconds,
          })
          const userBody = Buffer.concat([pbBytes(2, step.text), pbBytes(3, pbBytes(1, step.text))])
          const payload = Buffer.concat([
            pbVarint(1, AGY_STEP_TYPE_USER_INPUT),
            pbVarint(4, AGY_STEP_STATUS_DONE),
            pbBytes(5, meta),
            pbBytes(19, userBody),
          ])
          insertStmt.run(rowIdx++, AGY_STEP_TYPE_USER_INPUT, AGY_STEP_STATUS_DONE, meta, payload)
        } else if (step.kind === 'planner-text') {
          const meta = encodeStepMetadata({
            trajectoryId,
            sessionId,
            stepIndex: rowIdx,
            source: AGY_SOURCE_MODEL,
            executionId,
            epochSeconds,
          })
          const botId = `bot-${crypto.randomUUID()}`
          const plannerBody = Buffer.concat([
            pbBytes(1, step.text),
            pbBytes(6, botId),
            pbBytes(8, step.text),
            pbVarint(12, 2),
            pbBytes(14, pbBytes(2, pbBytes(1, GEMINI_DUMMY_THOUGHT_SIGNATURE))),
          ])
          const payload = Buffer.concat([
            pbVarint(1, AGY_STEP_TYPE_PLANNER_RESPONSE),
            pbVarint(4, AGY_STEP_STATUS_DONE),
            pbBytes(5, meta),
            pbBytes(20, plannerBody),
          ])
          insertStmt.run(rowIdx++, AGY_STEP_TYPE_PLANNER_RESPONSE, AGY_STEP_STATUS_DONE, meta, payload)
        }
      }
      db.exec('COMMIT')
      return { insertedRows: rowIdx }
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Best effort.
      }
      throw error
    }
  } finally {
    db.close()
  }
}

export async function waitForSqliteWalClear(dbPath, maxWaitMs = 800) {
  const walPath = `${dbPath}-wal`
  const deadline = Date.now() + maxWaitMs
  while (fs.existsSync(walPath) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

export async function waitForFile(filePath, maxWaitMs = 1000) {
  const deadline = Date.now() + maxWaitMs
  while (!fs.existsSync(filePath) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return fs.existsSync(filePath)
}
