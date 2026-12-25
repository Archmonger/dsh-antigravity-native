import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { INLINE_RESULT_BYTES, estimateTokens, fitInline } from '../lib/inline-budget.js'

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-inline-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const size = (result) => result.content.reduce((sum, block) =>
  sum + (block.type === 'image' ? Buffer.from(block.data, 'base64').length : Buffer.byteLength(block.text)), 0)
const image = (bytes) => ({ type: 'image', mimeType: 'image/png', data: Buffer.alloc(bytes, 7).toString('base64') })

test('a result within the cap passes through untouched', () => {
  const result = { content: [{ type: 'text', text: 'hello' }, image(4_000)] }
  assert.equal(fitInline(result, { dir: '/nonexistent' }), result)
})

test('long text keeps its head inline and saves the whole output', (t) => {
  const dir = scratch(t)
  const full = Array.from({ length: 2_000 }, (_, i) => `row ${i} ${'é'.repeat(10)}`).join('\n')
  const fitted = fitInline({ content: [{ type: 'text', text: full }], isError: true }, { dir, id: 'call/1', now: 1 })
  assert.equal(fitted.isError, true)
  assert.ok(size(fitted) <= INLINE_RESULT_BYTES)
  const text = fitted.content[0].text
  assert.ok(text.startsWith('row 0 '))
  assert.ok(!text.includes('\uFFFD'), 'no split multi-byte character')
  const match = /showing lines 1–(\d+) of 2000 .* saved at (\S+); read the rest with your read_file tool \(from line (\d+)\)/.exec(text)
  assert.ok(match, text.slice(-400))
  assert.equal(Number(match[3]), Number(match[1]) + 1)
  assert.equal(readFileSync(match[2], 'utf8'), full)
  assert.ok(match[2].startsWith(dir) && match[2].endsWith('1-call1.txt'))
})

test('an oversized image is saved for read_file while small ones stay inline', (t) => {
  const dir = scratch(t)
  const big = image(40_000)
  const fitted = fitInline({ content: [{ type: 'text', text: 'Screenshot taken.' }, image(1_000), big] }, { dir, id: 'c2', now: 2 })
  assert.ok(size(fitted) <= INLINE_RESULT_BYTES)
  assert.equal(fitted.content.filter((block) => block.type === 'image').length, 1, 'the small image stays inline')
  const note = fitted.content.map((block) => block.text ?? '').join('\n')
  assert.match(note, /Screenshot taken\./)
  const path = /Image 2 \(image\/png, 39\.1 KB\).* saved at (\S+) — open that file with your read_file tool/.exec(note)?.[1]
  assert.ok(path?.endsWith('.png'))
  assert.deepEqual(readFileSync(path), Buffer.from(big.data, 'base64'))
})

test('without an overflow directory the result is still cut to fit', () => {
  const fitted = fitInline({ content: [{ type: 'text', text: 'y'.repeat(50_000) }] })
  assert.ok(size(fitted) <= INLINE_RESULT_BYTES)
  assert.match(fitted.content[0].text, /could not be saved/)
})

test('token estimates count text at four characters and images at a fixed cost', () => {
  assert.equal(estimateTokens({ content: [{ type: 'text', text: 'abcdefgh' }, image(10)] }), 2 + 1_100)
})

test('fitContext keeps the newest harness message (a compaction nudge) inline when older context is huge', async () => {
  const { fitContext, inlineBytes } = await import('../lib/inline-budget.js')
  const { mkdtempSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'fitctx-'))
  const catalog = [{ type: 'text', text: 'skill catalog '.repeat(6000) }]
  const nudge = [{ type: 'text', text: 'Context pressure: call compress now.' }]
  const out = fitContext([catalog, nudge], { dir, id: 'x', limit: 6000 })
  const text = out.map((b) => b.text).join('')
  assert.match(text, /call compress now/)
  assert.ok(inlineBytes(out) <= 6000)
  const saved = /saved at (\S+\.txt)/.exec(text)[1]
  assert.match(readFileSync(saved, 'utf8'), /skill catalog/)
  rmSync(dir, { recursive: true, force: true })
})

test('fitContext returns everything when it fits', async () => {
  const { fitContext } = await import('../lib/inline-budget.js')
  const out = fitContext([[{ type: 'text', text: 'a' }], [{ type: 'text', text: 'b' }]])
  assert.deepEqual(out.map((b) => b.text), ['a', 'b'])
})

/** Same shape and size as a real bili nudge: request, long fixed rules, ranges, trailer. */
function realisticNudge() {
  const ranges = Array.from({ length: 11 }, (_, i) => `  m00${100 + i * 10}–m00${105 + i * 10}  2 msgs  3.1K [tool 100% | text 0%]`)
  return [
    { type: 'text', text: '<harness-context source="user">\n' },
    {
      type: 'text',
      text: [
        'This is an efficiency nudge to compress early and keep context lean.',
        '+34.6K since last nudge',
        'HOW TO COMPRESS',
        ...Array.from({ length: 62 }, (_, i) => `- fixed rule ${i} — ${'x'.repeat(80)}`),
        'Compressible ranges (11, oldest first):',
        ...ranges,
        `[Per-summary length budget: ${'y'.repeat(700)}]`,
        `[ACP marker integrity: ${'z'.repeat(780)}]`,
      ].join('\n'),
    },
    { type: 'text', text: '\n</harness-context>' },
  ]
}

test('a full-size compaction nudge keeps its request and every range inline', async () => {
  const { CONTEXT_RESERVE_BYTES, fitContext, inlineBytes } = await import('../lib/inline-budget.js')
  const dir = mkdtempSync(join(tmpdir(), 'fitctx-'))
  const nudge = realisticNudge()
  assert.ok(inlineBytes(nudge) > 8_500, `fixture is ${inlineBytes(nudge)} bytes`)
  const steering = [{ type: 'text', text: 'please also update the changelog' }]
  const out = fitContext([steering, nudge], { dir, id: 'n' })
  const text = out.map((b) => b.text).join('')
  assert.match(text, /efficiency nudge to compress early/)
  assert.match(text, /Compressible ranges \(11, oldest first\)/)
  assert.equal(text.match(/2 msgs {2}3\.1K/g).length, 11)
  assert.match(text, /please also update the changelog/, 'short steering is not crowded out')
  assert.match(text, /<\/harness-context>$/)
  assert.ok(inlineBytes(out) <= CONTEXT_RESERVE_BYTES)
  const saved = /saved at (\S+\.txt)/.exec(text)[1]
  assert.equal(readFileSync(saved, 'utf8'), nudge.map((b) => b.text).join(''))
  rmSync(dir, { recursive: true, force: true })
})

test('an oversized image in harness context is saved and pointed to, not dropped', async () => {
  const { fitContext } = await import('../lib/inline-budget.js')
  const dir = mkdtempSync(join(tmpdir(), 'fitctx-'))
  const out = fitContext([[{ type: 'text', text: 'look at this' }, image(20_000)]], { dir, id: 'i' })
  const text = out.map((b) => b.text ?? '').join('')
  assert.match(text, /look at this/)
  const saved = /saved at (\S+\.png)/.exec(text)[1]
  assert.equal(readFileSync(saved).length, 20_000)
  rmSync(dir, { recursive: true, force: true })
})
