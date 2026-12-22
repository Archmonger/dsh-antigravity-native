import test from 'node:test'
import assert from 'node:assert/strict'
import { buildWireRequest, wireToDshOptions } from '../lib/openai-wire.js'

// Regression: billion-context prefixes every wire message with an
// `<acp ...>mNNNNN</acp>` tag, including the wire-only tool-image carrier. The
// tag used to survive as a separate user message that was fingerprinted when
// it sat mid-history but not when it sat at the tail, so the request after
// every image tool round looked like an edited history and forced a full
// uncached replay into a fresh agy conversation.
async function taggedImageRound(extraText = '') {
  const { groups } = await import('../lib/history.js')
  const bytes = Buffer.from('jpeg-bytes')
  const history = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'look' }] },
    {
      role: 'assistant',
      source: { kind: 'model', provider: 'claude-native' },
      content: [{ type: 'tool-call', id: 'call_img', name: 'read_image', arguments: '{}' }],
    },
    {
      role: 'tool',
      toolCallId: 'call_img',
      content: [{ type: 'text', text: 'shot' }, { type: 'image', attachment: { mediaType: 'image/jpeg' } }],
    },
  ]
  const decode = async (messages) => {
    const { body, headers } = await buildWireRequest(
      { sessionId: 's', model: 'sonnet', messages },
      async () => ({ mediaType: 'image/jpeg', data: bytes }),
    )
    let ref = 0
    for (const message of body.messages) {
      if (message.role === 'system') continue
      const tag = `<acp tokens="19" type="text" time="t${Math.random()}">m${String(++ref).padStart(5, '0')}</acp>\n`
      if (typeof message.content === 'string') message.content = tag + message.content
      else if (Array.isArray(message.content)) message.content[0].text = tag + message.content[0].text
      else message.content = tag
    }
    const last = body.messages[body.messages.length - 1]
    if (extraText && Array.isArray(last.content)) last.content.push({ type: 'text', text: extraText })
    return wireToDshOptions(body, headers).messages
  }
  return { groups, history, decode }
}

test('a tagged tool-image carrier leaves no message behind and keeps the fingerprint stable', async () => {
  const { groups, history, decode } = await taggedImageRound()
  const atTail = await decode(history)
  assert.deepEqual(atTail.map((message) => message.role), ['user', 'assistant', 'tool'])
  assert.equal(atTail[2].content.filter((block) => block.type === 'image').length, 1)

  const later = await decode([
    ...history,
    { role: 'assistant', source: { kind: 'model', provider: 'claude-native' }, content: [{ type: 'text', text: 'done' }] },
  ])
  assert.deepEqual(later.map((message) => message.role), ['user', 'assistant', 'tool', 'assistant'])
  assert.deepEqual(
    groups(later).slice(0, 3).map((group) => group.hash),
    groups(atTail).map((group) => group.hash),
  )
})

test('middleware text on a tool-image carrier reaches agy but is never fingerprinted', async () => {
  const { groups, history, decode } = await taggedImageRound('Please compress the context.')
  const messages = await decode(history)
  assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant', 'tool', 'user'])
  assert.equal(messages[3].synthetic, true)
  assert.match(messages[3].content.map((block) => block.text).join(''), /Please compress the context\./)
  assert.deepEqual(groups(messages).map((group) => group.role), ['user', 'assistant', 'tool'])
  assert.equal(groups(messages)[2].end, 3)
})
