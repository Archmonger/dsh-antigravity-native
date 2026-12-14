/** Unit tests for the history fingerprints and content conversion. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { collectToolResults, groups, matchPrefix, replyGroup, systemText, unseenContent } from '../lib/history.js'

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const assistantText = (text, provider) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  source: { kind: 'model', provider },
})
const assistantTool = (id, name, args, provider) => ({
  role: 'assistant',
  content: [{ type: 'tool-call', id, name, arguments: args }],
  source: { kind: 'model', provider },
})
const toolResult = (id, text, isError) => ({
  role: 'tool',
  content: [{ type: 'text', text }],
  toolCallId: id,
  ...(isError === true ? { isError: true } : {}),
})

test('groups skips system messages and fingerprints roles and content', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'be nice' }] },
    user('hello'),
    assistantText('hi', 'antigravity-agent'),
  ]
  const result = groups(messages)
  assert.equal(result.length, 2)
  assert.equal(result[0].role, 'user')
  assert.equal(result[1].role, 'assistant')
  assert.equal(result[1].provider, 'antigravity-agent')
})

test('groups skips republished runtime context', () => {
  const messages = [
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'noise' }] },
    user('real'),
  ]
  const result = groups(messages)
  assert.equal(result.length, 1)
  assert.equal(result[0].role, 'user')
})

test('matchPrefix accepts assistant groups by position when the reply differs', () => {
  const messages = [user('a'), assistantText('b', 'antigravity-agent')]
  const current = groups(messages)
  const seen = [
    { role: 'user', hash: current[0].hash },
    { role: 'assistant', hash: 'normalized-by-the-harness', provider: 'antigravity-agent' },
  ]
  assert.equal(matchPrefix(seen, current), 2)
})

test('matchPrefix accepts assistant groups when only one side names a provider', () => {
  const withProvider = groups([assistantText('b', 'antigravity-agent')])
  assert.equal(matchPrefix([{ role: 'assistant', hash: 'x' }], withProvider), 1)
  const without = groups([assistantText('b')])
  assert.equal(matchPrefix([{ role: 'assistant', hash: 'x', provider: 'antigravity-agent' }], without), 1)
})

test('matchPrefix stops at the first differing non-assistant group', () => {
  const seen = [{ role: 'user', hash: 'x' }]
  assert.equal(matchPrefix(seen, groups([user('different')])), 0)
})

test('matchPrefix stops when both sides name different providers', () => {
  const current = groups([assistantText('b', 'claude-agent')])
  const seen = [{ role: 'assistant', hash: 'x', provider: 'antigravity-agent' }]
  assert.equal(matchPrefix(seen, current), 0)
})

test('unseenContent wraps history in a checkpoint and keeps the tail outside', async () => {
  const messages = [user('first'), assistantText('second-reply'), user('last question')]
  const blocks = await unseenContent(messages, 0)
  assert.ok(blocks[0].text.includes('<conversation-checkpoint>'))
  assert.ok(blocks[0].text.includes('<assistant>\nsecond-reply\n</assistant>'))
  assert.equal(blocks[1].text, 'last question')
})

test('unseenContent renders tool calls and results as readable text', async () => {
  const messages = [user('run it'), assistantTool('c1', 'bash', '{"command":"ls"}'), toolResult('c1', 'file.txt'), user('next')]
  const blocks = await unseenContent(messages, 0)
  const checkpoint = blocks[0].text
  assert.ok(checkpoint.includes('<tool-call id="c1" name="bash">'))
  assert.ok(checkpoint.includes('<tool-result call="c1">'))
  assert.ok(checkpoint.includes('file.txt'))
})

test('unseenContent from a start index drops seen history', async () => {
  const messages = [user('seen'), user('new')]
  const blocks = await unseenContent(messages, 1)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].text, 'new')
})

test('collectToolResults maps results by call id, first wins', () => {
  const messages = [toolResult('c1', 'one'), toolResult('c1', 'duplicate'), toolResult('c2', 'two', true)]
  const found = collectToolResults(messages, new Set(['c1', 'c2', 'c3']))
  assert.equal(found.get('c1').content[0].text, 'one')
  assert.equal(found.get('c2').isError, true)
  assert.equal(found.has('c3'), false)
})

test('replyGroup fingerprints like groups does', () => {
  const reply = [{ type: 'text', text: 'hello' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }]
  const group = replyGroup(reply)
  assert.equal(group.role, 'assistant')
  assert.equal(group.provider, 'antigravity-agent')
  const fromMessages = groups([{ role: 'assistant', content: reply }])
  assert.equal(group.hash, fromMessages[0].hash)
})

test('systemText reads the system message and options.system', () => {
  assert.equal(systemText({ system: 'top' }), 'top')
  assert.equal(systemText({ messages: [{ role: 'system', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }] }), 'a\n\nb')
  assert.equal(systemText({}), '')
})