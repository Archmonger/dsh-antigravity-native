import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTEXT_ESTIMATE_FIELD, OpenAiStreamEncoder, __testing, aggregateChunks } from '../lib/openai-wire.js'

const finalUsage = (encoder) => JSON.parse(encoder.finish().split('\n\n')[0].slice('data: '.length)).usage

test('a step without a model call sends a flagged estimate on the wire', () => {
  const encoder = new OpenAiStreamEncoder('m')
  encoder.push({ type: 'context-estimate', promptTokens: 1_500, cachedTokens: 1_200 })
  const usage = finalUsage(encoder)
  assert.deepEqual(usage, {
    prompt_tokens: 1_500,
    completion_tokens: 0,
    total_tokens: 1_500,
    prompt_tokens_details: { cached_tokens: 1_200 },
    [CONTEXT_ESTIMATE_FIELD]: true,
  })
  assert.equal(__testing.dshUsage(usage), undefined, 'the decoder never hands the estimate to DSH')
})

test('real usage wins over an estimate', () => {
  const encoder = new OpenAiStreamEncoder('m')
  encoder.push({ type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } })
  encoder.push({ type: 'context-estimate', promptTokens: 999 })
  assert.equal(finalUsage(encoder).prompt_tokens, 10)
  assert.equal(aggregateChunks([{ type: 'context-estimate', promptTokens: 50 }], 'm').usage[CONTEXT_ESTIMATE_FIELD], true)
})

test('the SSE decoder drops a flagged estimate but keeps real usage', async () => {
  const { openAiResponseChunks } = await import('../lib/openai-wire.js')
  const decode = async (usage) => {
    const body = `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage })}\n\ndata: [DONE]\n\n`
    const chunks = []
    for await (const chunk of openAiResponseChunks(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))) chunks.push(chunk)
    return chunks
  }
  const estimated = await decode({ prompt_tokens: 900, completion_tokens: 0, total_tokens: 900, [CONTEXT_ESTIMATE_FIELD]: true })
  assert.equal(estimated.filter((chunk) => chunk.type === 'usage').length, 0)
  assert.ok(estimated.some((chunk) => chunk.type === 'finish'))
  const real = await decode({ prompt_tokens: 900, completion_tokens: 5, total_tokens: 905 })
  assert.equal(real.filter((chunk) => chunk.type === 'usage').length, 1)
})
