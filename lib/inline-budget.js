/**
 * Keep harness tool results inside what Antigravity shows the model inline.
 *
 * agy (1.6.x) enforces a server-side cap of about 10 KiB per MCP tool result
 * (`mcp_max_output_bytes`), and it is all-or-nothing:
 *
 * - Text above the cap is replaced wholesale by a pointer to a spill file
 *   (`.system_generated/steps/<n>/output.txt`); the model gets no inline text
 *   at all and must spend an extra, DSH-invisible `read_file` round on it.
 *   Splitting the text into several blocks or a `resource` block does not help:
 *   the cap is measured on the whole result.
 * - An image above roughly the same size is offloaded to `media_<n>.png` and
 *   silently dropped from the model's input: the model never sees it.
 *
 * Measured live: text spills from about 10,240 bytes; a 9,373-byte PNG is
 * seen while a 16,556-byte one is dropped. agy's own `read_file` shows images
 * of any size (`MediaResolution=high`) and pages text files.
 *
 * `fitInline` therefore keeps every result under the cap: small images and
 * the head of long text stay inline, and whatever does not fit is saved to a
 * plugin-owned overflow directory that the permissions document allows
 * `read_file` on, with an explicit note telling the model where it is.
 *
 * @module dsh-antigravity-native/inline-budget
 */

import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Inline byte budget per tool result, kept below agy's ~10,240-byte cap. */
export const INLINE_RESULT_BYTES = 9_600

/** Room reserved for the truncation note appended to inline text. */
const NOTE_RESERVE_BYTES = 900

/** Rough model-token cost of one inline image (Gemini high media resolution). */
export const IMAGE_TOKENS = 1_100

/** Overflow files older than this are pruned. */
const KEEP_MS = 24 * 60 * 60_000

/** Minimum interval between prune sweeps of one directory. */
const PRUNE_EVERY_MS = 10 * 60_000

const lastPrune = new Map()

const EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

/** UTF-8 byte length of a string. */
function bytes(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

/** Decoded byte size of a base64 payload. */
function base64Bytes(data) {
  const text = String(data ?? '')
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((text.length * 3) / 4) - padding)
}

/** Size agy measures for one MCP content block. */
function blockBytes(block) {
  if (block?.type === 'image') return base64Bytes(block.data)
  if (block?.type === 'text') return bytes(block.text)
  return bytes(JSON.stringify(block ?? null))
}

/** A filesystem-safe fragment of a tool-call id. */
function safeId(id) {
  const cleaned = String(id ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(-48)
  return cleaned.length > 0 ? cleaned : 'result'
}

/** Delete overflow files past their retention, at most once per interval. */
function prune(dir, now) {
  const last = lastPrune.get(dir) ?? 0
  if (now - last < PRUNE_EVERY_MS) return
  lastPrune.set(dir, now)
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    const path = join(dir, name)
    try {
      if (now - statSync(path).mtimeMs > KEEP_MS) unlinkSync(path)
    } catch {
      // A concurrent prune or an unreadable entry is not worth failing a turn.
    }
  }
}

/** Write one overflow file; returns its path, or undefined when it failed. */
function save(dir, name, data, log) {
  try {
    mkdirSync(dir, { recursive: true })
    prune(dir, Date.now())
    const path = join(dir, name)
    writeFileSync(path, data)
    return path
  } catch (error) {
    log?.warn?.('antigravity-native: could not save oversized tool output to %s: %s', dir, error?.message ?? error)
    return undefined
  }
}

/**
 * The longest prefix of `text` within `limit` UTF-8 bytes, cut at a line
 * boundary when one exists in the second half of the window.
 */
function headOf(text, limit) {
  if (bytes(text) <= limit) return text
  let head = Buffer.from(text, 'utf8').subarray(0, Math.max(0, limit)).toString('utf8')
  // A multi-byte character cut in half decodes as U+FFFD; drop it.
  head = head.replace(/\uFFFD+$/, '')
  const newline = head.lastIndexOf('\n')
  if (newline >= head.length / 2) head = head.slice(0, newline + 1)
  return head
}

/** Number of lines in `text` (a trailing newline does not open a line). */
function lineCount(text) {
  if (text.length === 0) return 0
  const lines = text.split('\n').length
  return text.endsWith('\n') ? lines - 1 : lines
}

/**
 * Fit one MCP tool result inside agy's inline cap.
 *
 * @param {{content: object[], isError?: boolean}} result - MCP call result.
 * @param {{dir?: string, id?: string, limit?: number, log?: any, now?: number}} [options]
 *        `dir` is the overflow directory (no directory: truncate without saving).
 * @returns {{content: object[], isError?: boolean}} the same result when it fits,
 *          otherwise a new result whose content fits.
 */
export function fitInline(result, options = {}) {
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : INLINE_RESULT_BYTES
  const content = Array.isArray(result?.content) ? result.content : []
  const total = content.reduce((sum, block) => sum + blockBytes(block), 0)
  if (total <= limit) return result

  const stamp = `${options.now ?? Date.now()}-${safeId(options.id)}`
  const texts = content.filter((block) => block?.type === 'text').map((block) => String(block.text ?? ''))
  const fullText = texts.join('\n\n')
  const textBytes = bytes(fullText)
  // Text keeps priority over pixels: a result's text usually says what an image
  // shows, and the head of long text is often all the model needs.
  const textReserve = Math.min(textBytes, Math.floor(limit / 3)) + NOTE_RESERVE_BYTES

  const images = []
  const imageNotes = []
  let imageBytes = 0
  let imageIndex = 0
  for (const block of content) {
    if (block?.type !== 'image') continue
    imageIndex++
    const size = base64Bytes(block.data)
    if (imageBytes + size + textReserve <= limit) {
      images.push(block)
      imageBytes += size
      continue
    }
    const mime = typeof block.mimeType === 'string' ? block.mimeType : 'image/png'
    const ext = EXTENSIONS[mime.toLowerCase()] ?? 'bin'
    const path = options.dir === undefined
      ? undefined
      : save(options.dir, `${stamp}-image${imageIndex}.${ext}`, Buffer.from(String(block.data ?? ''), 'base64'), options.log)
    const kb = (size / 1024).toFixed(1)
    imageNotes.push(path === undefined
      ? `[Image ${imageIndex} (${mime}, ${kb} KB) is too large for the Antigravity MCP bridge to show inline (about 10 KiB per tool result) and could not be saved for viewing.]`
      : `[Image ${imageIndex} (${mime}, ${kb} KB) is too large for the Antigravity MCP bridge to show inline (about 10 KiB per tool result). It is saved at ${path} — open that file with your read_file tool to view it.]`)
  }

  const notesText = imageNotes.join('\n')
  const textBudget = Math.max(0, limit - imageBytes - bytes(notesText) - NOTE_RESERVE_BYTES)
  const out = []
  if (textBytes > textBudget) {
    const path = options.dir === undefined
      ? undefined
      : save(options.dir, `${stamp}.txt`, fullText, options.log)
    const head = headOf(fullText, textBudget)
    const shown = lineCount(head)
    const lines = lineCount(fullText)
    const where = path === undefined
      ? 'The complete output could not be saved.'
      : `The complete output is saved at ${path}; read the rest with your read_file tool (from line ${shown + 1}) instead of re-running the tool.`
    out.push({
      type: 'text',
      text: `${head}${head.endsWith('\n') || head.length === 0 ? '' : '\n'}\n[Output truncated for the Antigravity MCP bridge (about 10 KiB inline per tool result): showing lines 1–${shown} of ${lines} (${bytes(head)} of ${textBytes} bytes). ${where}]`,
    })
  } else {
    for (const text of texts) out.push({ type: 'text', text })
  }
  if (notesText.length > 0) out.push({ type: 'text', text: notesText })
  out.push(...images)
  if (out.length === 0) out.push({ type: 'text', text: '(no output)' })
  return { content: out, ...(result?.isError === true ? { isError: true } : {}) }
}

/**
 * Rough number of model tokens one MCP result adds to agy's context: about
 * four characters per text token, plus a fixed cost per inline image.
 *
 * @param {{content?: object[]}} result
 * @returns {number}
 */
export function estimateTokens(result) {
  let tokens = 0
  for (const block of result?.content ?? []) {
    if (block?.type === 'image') tokens += IMAGE_TOKENS
    else if (block?.type === 'text') tokens += Math.ceil(String(block.text ?? '').length / 4)
    else tokens += Math.ceil(JSON.stringify(block ?? null).length / 4)
  }
  return tokens
}

/** Inline bytes reserved for harness context riding on a tool result. */
export const CONTEXT_RESERVE_BYTES = 7_000

/** Most of that reserve one oversized message may use for its excerpt. */
const EXCERPT_BYTES = 4_800

/** The part of an excerpt taken from the start of the message. */
const EXCERPT_HEAD_BYTES = 1_300

/** The longest suffix of `text` within `limit` UTF-8 bytes, starting on a line when possible. */
function tailOf(text, limit) {
  if (bytes(text) <= limit) return text
  const raw = Buffer.from(text, 'utf8')
  const tail = raw.subarray(raw.length - Math.max(0, limit)).toString('utf8').replace(/^\uFFFD+/, '')
  const newline = tail.indexOf('\n')
  return newline >= 0 && newline < tail.length / 2 ? tail.slice(newline + 1) : tail
}

/** All text of one message's blocks. */
function groupText(group) {
  return group.filter((block) => block?.type === 'text').map((block) => String(block.text ?? '')).join('')
}

/**
 * Fit harness context (compaction nudges, steering, reminders) that rides on a
 * tool result.
 *
 * The newest message matters most: bili appends its compaction nudge last. A
 * real nudge is about 9.6 KB, so it can never share agy's ~10 KiB cap with a
 * tool result. Its request is at the start and its compressible ranges are at
 * the end, around several KB of fixed instructions, so an oversized newest
 * message keeps both ends inline and its full text goes to a file. A bare
 * pointer is not enough: the model does not open it. Older messages stay whole
 * while they fit, newest first; the rest share one file and one pointer.
 *
 * @param {readonly object[][]} groups - MCP content blocks, one array per message.
 * @param {{dir?: string, id?: string, limit?: number, log?: any, now?: number}} [options]
 * @returns {object[]} flat MCP content blocks, within `limit` plus one short pointer.
 */
export function fitContext(groups, options = {}) {
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : CONTEXT_RESERVE_BYTES
  const stamp = `${options.now ?? Date.now()}-${safeId(options.id)}`
  const store = (name, text) => options.dir === undefined ? undefined : save(options.dir, `${stamp}-${name}.txt`, text, options.log)
  const kept = []
  const spilled = []
  const images = []
  let used = 0
  for (let index = groups.length - 1; index >= 0; index--) {
    const group = groups[index]
    const size = inlineBytes(group)
    if (used + size <= limit) {
      kept.unshift(group)
      used += size
      continue
    }
    images.unshift(...group.filter((block) => block?.type === 'image'))
    const text = groupText(group)
    if (index < groups.length - 1) {
      spilled.unshift(text)
      continue
    }
    const budget = Math.min(EXCERPT_BYTES, limit)
    if (bytes(text) <= budget) {
      // Only the images were too large; the text stays whole.
      const block = { type: 'text', text }
      kept.unshift([block])
      used += blockBytes(block)
      continue
    }
    const path = store('context', text)
    const where = path === undefined
      ? 'the omitted part could not be saved'
      : `the full message is saved at ${path}; read it with your read_file tool before acting on this message`
    const note = `\n[... middle of this message omitted to fit the Antigravity MCP bridge; ${where} ...]\n`
    const room = Math.max(0, budget - bytes(note))
    const head = headOf(text, Math.min(EXCERPT_HEAD_BYTES, Math.floor(room / 3)))
    const block = { type: 'text', text: `${head}${note}${tailOf(text, room - bytes(head))}` }
    kept.unshift([block])
    used += blockBytes(block)
  }
  if (spilled.length > 0) {
    const text = spilled.join('\n')
    const path = store('context-older', text)
    // Steering typed by the user must be read; catalogs and reminders may not matter.
    const when = text.includes('<harness-context source="user">') ? 'before continuing' : 'if it is relevant'
    kept.unshift([{
      type: 'text',
      text: path === undefined
        ? `[Harness context (${bytes(text)} bytes) was too large to show inline and could not be saved.]`
        : `[Harness context (${bytes(text)} bytes) is too large to show inline; it is saved at ${path}. Read it with your read_file tool ${when}.]`,
    }])
  }
  // A 1-byte limit keeps no pixels inline: each image is saved and pointed to.
  if (images.length > 0) {
    kept.unshift(fitInline({ content: images }, { ...options, id: `${safeId(options.id)}-context`, limit: 1 }).content)
  }
  return kept.flat()
}

/** Total inline bytes of MCP content blocks. */
export function inlineBytes(blocks) {
  return blocks.reduce((sum, block) => sum + blockBytes(block), 0)
}
