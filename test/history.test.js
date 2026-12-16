/** Unit tests for the history fingerprints and content conversion. */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanSystemPrompt,
  chunkBlocks,
  collectToolResults,
  contentBytes,
  groups,
  matchPrefix,
  replyGroup,
  sessionWorkspace,
  splitTextByBytes,
  systemText,
  unseenContent,
  unseenParts,
} from '../lib/history.js'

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
    assistantText('hi', 'antigravity-native'),
  ]
  const result = groups(messages)
  assert.equal(result.length, 2)
  assert.equal(result[0].role, 'user')
  assert.equal(result[1].role, 'assistant')
  assert.equal(result[1].provider, 'antigravity-native')
})

test('groups includes republished runtime context and compaction checkpoints', () => {
  const messages = [
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'noise' }] },
    {
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      content: [{ type: 'text', text: '<compacted-summary>summary</compacted-summary>' }],
    },
    user('real'),
  ]
  const result = groups(messages)
  assert.equal(result.length, 3)
  assert.deepEqual(result.map((group) => group.role), ['user', 'user', 'user'])
  assert.notEqual(result[0].hash, result[2].hash, 'source kind distinguishes injected context from a user turn')
  assert.notEqual(result[1].hash, result[2].hash, 'a compaction checkpoint has its own fingerprint')
})

test('matchPrefix rejects an assistant reply that was edited or rewritten', () => {
  const messages = [user('a'), assistantText('b', 'antigravity-native')]
  const current = groups(messages)
  const seen = [
    { role: 'user', hash: current[0].hash },
    { role: 'assistant', hash: 'different-content', provider: 'antigravity-native' },
  ]
  assert.equal(matchPrefix(seen, current), 1)
})

test('matchPrefix matches assistant groups when only one side names a provider', () => {
  const withProvider = groups([assistantText('b', 'antigravity-native')])
  assert.equal(matchPrefix([{ role: 'assistant', hash: withProvider[0].hash }], withProvider), 1)
  const without = groups([assistantText('b')])
  assert.equal(matchPrefix([{ role: 'assistant', hash: without[0].hash, provider: 'antigravity-native' }], without), 1)
})

test('matchPrefix stops at the first differing group', () => {
  const seen = [{ role: 'user', hash: 'x' }]
  assert.equal(matchPrefix(seen, groups([user('different')])), 0)
})

test('matchPrefix stops when both sides name different providers', () => {
  const current = groups([assistantText('b', 'claude-agent')])
  const seen = [{ role: 'assistant', hash: current[0].hash, provider: 'antigravity-native' }]
  assert.equal(matchPrefix(seen, current), 0)
})

test('matchPrefix detects a compaction that replaced earlier history', () => {
  const before = groups([user('first'), assistantText('reply', 'antigravity-native'), user('second')])
  const seen = before.map(({ role, hash, provider }) => ({ role, hash, ...(provider === undefined ? {} : { provider }) }))
  const compacted = groups([
    {
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      content: [{ type: 'text', text: '<compacted-summary>summary of first turn</compacted-summary>' }],
    },
    user('second'),
  ])
  assert.equal(matchPrefix(seen, compacted), 0)
})

test('unseenContent wraps history in a checkpoint and keeps the tail outside', async () => {
  const messages = [user('first'), assistantText('second-reply'), user('last question')]
  const blocks = await unseenContent(messages, 0)
  assert.ok(blocks[0].text.includes('<conversation-checkpoint>'))
  assert.ok(blocks[0].text.includes('<assistant>\nsecond-reply\n</assistant>'))
  assert.equal(blocks[1].text, 'last question')
})

test('unseenParts separates prior history from the trailing current request', async () => {
  const messages = [user('first'), assistantText('reply'), user('question')]
  const parts = await unseenParts(messages, 0)
  assert.equal(parts.history.length, 1)
  assert.ok(parts.history[0].text.includes('<conversation-checkpoint>'))
  assert.equal(parts.current.length, 1)
  assert.equal(parts.current[0].text, 'question')
  assert.deepEqual(await unseenContent(messages, 0), [...parts.history, ...parts.current])
})

test('unseenParts keeps producer-sourced user context in history and names its origin', async () => {
  const messages = [
    user('first'),
    assistantText('reply'),
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'snapshot text' }] },
    { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'checkpoint summary' }] },
    user('current question'),
  ]
  const parts = await unseenParts(messages, 0)
  assert.equal(parts.current.length, 1)
  assert.equal(parts.current[0].text, 'current question')
  const history = parts.history[0].text
  assert.ok(history.includes('<user source="runtime-context" form="snapshot">'))
  assert.ok(history.includes('<user source="compact-checkpoint">'))
  assert.ok(history.includes('checkpoint summary'))
})

test('splitTextByBytes preserves every character and stays within the byte budget', () => {
  const text = `${'a'.repeat(120)}\n${'b'.repeat(90)}\n尾`
  const parts = splitTextByBytes(text, 100)
  assert.equal(parts.join(''), text)
  for (const part of parts) assert.ok(Buffer.byteLength(part, 'utf8') <= 100)
  assert.ok(parts.length >= 2)
})

test('splitTextByBytes never cuts a multi-byte code point', () => {
  const text = '😀漢字'.repeat(300)
  for (const budget of [5, 7, 13, 64]) {
    const parts = splitTextByBytes(text, budget)
    assert.equal(parts.join(''), text)
    for (const part of parts) assert.ok(Buffer.byteLength(part, 'utf8') <= budget)
  }
})

test('chunkBlocks splits text blocks and keeps non-text blocks whole', () => {
  const image = { type: 'image', data: 'AQID', mimeType: 'image/png' }
  const blocks = [
    { type: 'text', text: 'x'.repeat(250) },
    image,
    { type: 'text', text: 'y'.repeat(50) },
  ]
  const chunks = chunkBlocks(blocks, 100)
  assert.ok(chunks.length >= 3)
  assert.equal(chunks.flat().filter((block) => block.type === 'image').length, 1)
  assert.equal(chunks.flat().filter((block) => block.type === 'image')[0], image)
  assert.equal(contentBytes(blocks), 300)
  for (const chunk of chunks) assert.ok(contentBytes(chunk) <= 100)
  const combined = chunks.flat().filter((block) => block.type === 'text').map((block) => block.text).join('')
  assert.equal(combined, `${'x'.repeat(250)}${'y'.repeat(50)}`)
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

test('image blocks use ACP shape for ACP, placeholder text for stream-json, Anthropic otherwise', async () => {
  const image = {
    role: 'user',
    content: [{ type: 'image', attachment: { name: 'shot.png', mediaType: 'image/png' } }],
  }
  const readImage = async () => ({ mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) })
  const acp = await unseenContent([image], 0, readImage, 'acp')
  assert.deepEqual(acp[acp.length - 1], { type: 'image', data: 'AQID', mimeType: 'image/png' })
  const anthropic = await unseenContent([image], 0, readImage)
  assert.deepEqual(anthropic[anthropic.length - 1], {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'AQID' },
  })
  const text = await unseenContent([image], 0, readImage, 'text')
  assert.deepEqual(text[text.length - 1], { type: 'text', text: '[image: shot.png]' })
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
  assert.equal(group.provider, 'antigravity-native')
  const fromMessages = groups([{ role: 'assistant', content: reply }])
  assert.equal(group.hash, fromMessages[0].hash)
})

test('systemText reads the system message and options.system', () => {
  assert.equal(systemText({ system: 'top' }), 'top')
  assert.equal(systemText({ messages: [{ role: 'system', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }] }), 'a\n\nb')
  assert.equal(systemText({}), '')
})

test('systemText strips the provider persona line so model switches keep a stable digest', () => {
  const one = systemText({ system: 'You are an AI agent powered by DeepSeek.\n\nBe terse.' })
  const two = systemText({ system: 'You are an AI agent powered by Anthropic.\n\nBe terse.' })
  assert.equal(one, 'Be terse.')
  assert.equal(two, 'Be terse.')
  assert.equal(cleanSystemPrompt('You are a coding assistant powered by X.'), '')
})

test('unseenParts keeps trailing ambient context out of the current request', async () => {
  const messages = [
    user('first'),
    assistantText('reply'),
    user('real question'),
    {
      role: 'user',
      source: { kind: 'runtime-context', form: 'snapshot' },
      content: [{ type: 'text', text: '<system-reminder>ambient</system-reminder>' }],
    },
  ]
  const parts = await unseenParts(messages, 0)
  assert.equal(parts.current.length, 1)
  assert.equal(parts.current[0].text, 'real question')
  assert.ok(parts.history.some((block) => block.text?.includes('ambient') === true), 'ambient context still reaches agy')
})

test('unseenParts treats a system-reminder-only user turn with no source as ambient', async () => {
  const messages = [
    user('real question'),
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>session relabeled</system-reminder>' }] },
  ]
  const parts = await unseenParts(messages, 0)
  assert.equal(parts.current.length, 1)
  assert.equal(parts.current[0].text, 'real question')
})

test('unseenParts keeps trailing producer-sourced context out of the current request', async () => {
  const messages = [
    user('real question'),
    {
      role: 'user',
      source: { kind: 'compaction-hint', form: 'notice' },
      content: [{ type: 'text', text: 'injected notice' }],
    },
  ]
  const parts = await unseenParts(messages, 0)
  assert.equal(parts.current.length, 1)
  assert.equal(parts.current[0].text, 'real question')
  assert.ok(parts.history.some((block) => block.text?.includes('injected notice') === true))
})

test('developer tool-registry transitions render and fingerprint by tool name', async () => {
  const withBash = [
    {
      role: 'developer',
      source: { kind: 'tool-registry' },
      content: [{ type: 'tool-addition', toolName: 'bash' }],
    },
    user('hi'),
  ]
  const withGrep = [
    {
      role: 'developer',
      source: { kind: 'tool-registry' },
      content: [{ type: 'tool-addition', toolName: 'grep' }],
    },
    user('hi'),
  ]
  assert.notEqual(groups(withBash)[0].hash, groups(withGrep)[0].hash)
  const blocks = await unseenContent(withBash, 0)
  assert.ok(blocks[0].text.includes('<developer>'))
  assert.ok(blocks[0].text.includes('<tool-addition name="bash" />'))
})

test('sessionWorkspace reads the runtime-context working-directory section', () => {
  const messages = [
    user('Current working directory: "/not/a/snapshot"'),
    {
      role: 'user',
      source: {
        kind: 'runtime-context',
        sections: [{ name: 'working-directory:current', text: 'Current working directory: "/home/mark/Repositories/basalt".' }],
      },
      content: [{ type: 'text', text: 'runtime text' }],
    },
  ]
  assert.equal(sessionWorkspace(messages), '/home/mark/Repositories/basalt')
})

test('sessionWorkspace falls back to a runtime-context system reminder in content', () => {
  const messages = [
    {
      role: 'user',
      source: { kind: 'runtime-context' },
      content: [
        {
          type: 'text',
          text: '<system-reminder>\nThe following information describes your current session:\n\nCurrent working directory: "/tmp/work space/repo".\n</system-reminder>',
        },
      ],
    },
  ]
  assert.equal(sessionWorkspace(messages), '/tmp/work space/repo')
})

test('sessionWorkspace ignores ordinary user prompts and uses the latest snapshot', () => {
  assert.equal(sessionWorkspace([user('Current working directory: "/etc"')]), undefined)
  const snapshot = (cwd) => ({
    role: 'user',
    source: { kind: 'runtime-context', sections: [{ name: 'working-directory:current', text: `Current working directory: "${cwd}".` }] },
    content: [{ type: 'text', text: `Current working directory: "${cwd}".` }],
  })
  assert.equal(sessionWorkspace([snapshot('/one'), user('hi'), snapshot('/two')]), '/two')
  assert.equal(sessionWorkspace(undefined), undefined)
})
