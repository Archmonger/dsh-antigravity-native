import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AntigravityAdapter } from '../lib/adapter.js'
import { buildWireRequest, openAiResponseChunks, wireToDshOptions } from '../lib/openai-wire.js'

const FAKE_AGY = fileURLToPath(new URL('../scripts/fake-agy.mjs', import.meta.url))
const FAKE_ACP = fileURLToPath(new URL('../scripts/fake-agy-acp.mjs', import.meta.url))

const ENV_KEYS = [
  'DSH_HOME',
  'FAKE_AGY_SCENARIO',
  'FAKE_AGY_STATE',
  'FAKE_AGY_TOOL',
  'FAKE_AGY_TOOL_ARGS',
  'FAKE_AGY_PROMPTS',
  'FAKE_AGY_TOOL_RESULTS',
  'FAKE_AGY_STARTUPS',
  'FAKE_AGY_TICK_MS',
  'FAKE_ACP_STATE',
  'FAKE_ACP_PROMPTS',
  'FAKE_ACP_STARTUPS',
  'FAKE_ACP_TICK_MS',
  'ANTIGRAVITY_GEMINI_DIR',
]

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wire-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const saved = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
  process.env.DSH_HOME = join(dir, 'dsh-home')
  process.env.FAKE_AGY_STATE = join(dir, 'agy-state')
  process.env.FAKE_AGY_PROMPTS = join(dir, 'agy-prompts.ndjson')
  process.env.FAKE_AGY_STARTUPS = join(dir, 'agy-startups.ndjson')
  process.env.FAKE_AGY_TICK_MS = '1'
  process.env.FAKE_ACP_STATE = join(dir, 'acp-state')
  process.env.FAKE_ACP_PROMPTS = join(dir, 'acp-prompts.ndjson')
  process.env.FAKE_ACP_STARTUPS = join(dir, 'acp-startups.ndjson')
  process.env.FAKE_ACP_TICK_MS = '1'
  process.env.ANTIGRAVITY_GEMINI_DIR = join(dir, 'gemini-home')
  return {
    dir,
    config: (extra = {}) => ({
      executable: FAKE_AGY,
      mcpConfigPath: join(dir, 'mcp_config.json'),
      parkQuiesceMs: 120,
      transport: 'stream-json',
      models: [{ id: 'gemini-test', name: 'Gemini Test' }],
      ...extra,
    }),
    prompts: () => {
      if (!existsSync(process.env.FAKE_AGY_PROMPTS)) return []
      return readFileSync(process.env.FAKE_AGY_PROMPTS, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line))
    },
    startups: () => {
      if (!existsSync(process.env.FAKE_AGY_STARTUPS)) return []
      return readFileSync(process.env.FAKE_AGY_STARTUPS, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line))
    },
    acpPrompts: () => {
      if (!existsSync(process.env.FAKE_ACP_PROMPTS)) return []
      return readFileSync(process.env.FAKE_ACP_PROMPTS, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line))
    },
  }
}

const text = (value) => [{ type: 'text', text: value }]
const user = (value, source) => ({ role: 'user', content: text(value), ...(source ? { source } : {}) })
const assistant = (value, extra = {}) => ({
  role: 'assistant',
  content: text(value),
  source: { kind: 'model', provider: 'antigravity-native' },
  ...extra,
})

test('OpenAI wire roundtrip keeps every message, tool call, source and metadata', async () => {
  const toolHistory = {
    tools: [{ name: 'bash', description: 'shell', parameters: { type: 'object', properties: {} } }],
    updates: [{ messageId: 'm1', additions: [{ name: 'bash' }] }],
  }
  const options = {
    provider: 'antigravity-native',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    sessionId: 'session-wire',
    purpose: 'compaction',
    system: 'top-level-system',
    tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    toolHistory,
    temperature: 0.2,
    maxTokens: 1234,
    stop: ['STOP'],
    messages: [
      { role: 'system', content: text('leading-system') },
      { role: 'developer', content: text('developer-registry') },
      user('prior user'),
      {
        role: 'assistant',
        source: { kind: 'model', provider: 'other-model' },
        content: [
          { type: 'reasoning', text: 'thought' },
          { type: 'text', text: 'calling tool' },
          { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
        ],
      },
      { role: 'tool', toolCallId: 'call_1', isError: true, content: text('tool failed') },
      user('hidden runtime', { kind: 'runtime-context', form: 'snapshot', slot: 's1' }),
      { role: 'user', content: text('ambient'), source: { kind: 'time-context' } },
      user('current user'),
    ],
  }
  const { body, headers } = await buildWireRequest(options)
  assert.equal(body.model, 'gemini-4-neon')
  assert.equal(body.messages[0].role, 'system')
  assert.ok(body.messages[0].content.includes('top-level-system'))
  assert.equal(body.messages[1].role, 'system')
  assert.ok(body.messages[1].content.includes('leading-system'))
  assert.equal(body.messages[2].role, 'developer')
  assert.equal(body.messages.filter((m) => m.role === 'system' || m.role === 'developer').length, 3)
  assert.equal(body.messages.filter((m) => m.role !== 'system' && m.role !== 'developer').length, 6)
  assert.equal(body.tool_history.tools[0].name, 'bash')
  assert.equal(headers['x-dsh-session-id'], 'session-wire')
  assert.equal(headers['x-dsh-purpose'], 'compaction')

  const restored = wireToDshOptions(body, headers)
  assert.equal(restored.sessionId, 'session-wire')
  assert.equal(restored.purpose, 'compaction')
  assert.equal(restored.model, 'gemini-4-neon')
  assert.equal(restored.reasoningEffort, 'high')
  assert.equal(restored.provider, 'antigravity-native')
  assert.deepEqual(restored.toolHistory, toolHistory)
  assert.equal(restored.tools[0].name, 'read_file')
  assert.equal(restored.messages.length, 9)
  assert.equal(restored.messages[0].role, 'system')
  assert.equal(restored.messages[1].role, 'system')
  assert.equal(restored.messages[2].role, 'developer')
  assert.deepEqual(restored.messages[3].content, text('prior user'))
  const restoredAssistant = restored.messages[4]
  assert.equal(restoredAssistant.source.provider, 'other-model')
  assert.deepEqual(restoredAssistant.content.map((block) => block.type), ['reasoning', 'text', 'tool-call'])
  assert.equal(restoredAssistant.content[2].arguments, '{"path":"a.txt"}')
  const restoredTool = restored.messages[5]
  assert.equal(restoredTool.role, 'tool')
  assert.equal(restoredTool.toolCallId, 'call_1')
  assert.equal(restoredTool.isError, true)
  const hidden = restored.messages[6]
  assert.deepEqual(hidden.source, { kind: 'runtime-context', form: 'snapshot', slot: 's1' })
  assert.equal(restored.messages[7].source.kind, 'time-context')
  assert.equal(restored.messages[8].content[0].text, 'current user')
  assert.equal(body.user, 'session-wire')
})

test('OpenAI wire roundtrip preserves deferred tool loading', async () => {
  const { body } = await buildWireRequest({
    model: 'gemini-test',
    tools: [
      { name: 'lazy_tool', description: 'loaded on demand', parameters: { type: 'object', properties: {} }, deferLoading: true },
    ],
    messages: [user('hello')],
  })
  assert.equal(body.tools[0].deferLoading, true)
  const options = wireToDshOptions(body)
  assert.equal(options.tools[0].deferLoading, true)
})

test('OpenAI wire preserves boundaries between system and user text blocks', async () => {
  const request = await buildWireRequest({
    provider: 'antigravity-native',
    model: 'gemini-4-neon',
    messages: [
      {
        role: 'system',
        content: [
          { type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' },
          { type: 'text', text: '## Task planning with Timeline\n\nUse timeline_pull.' },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'first paragraph' },
          { type: 'text', text: 'second paragraph' },
        ],
      },
    ],
  })
  assert.match(request.body.messages[0].content, /Harness\.\n\n## Task planning with Timeline/)
  assert.equal(request.body.messages[1].content, 'first paragraph\n\nsecond paragraph')
  const restored = wireToDshOptions(request.body)
  assert.match(restored.messages[0].content[0].text, /## Task planning with Timeline/)
  assert.equal(restored.messages[1].content[0].text, 'first paragraph\n\nsecond paragraph')
})

test('OpenAI SSE decoder accepts CRLF event separators', async () => {
  const encoder = new TextEncoder()
  const events = [
    'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\r\n\r\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":2}}\r\n\r\n',
    'data: [DONE]\r\n\r\n',
  ]
  const stream = new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(event))
      controller.close()
    },
  })
  const response = new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  const chunks = []
  for await (const chunk of openAiResponseChunks(response)) chunks.push(chunk)
  const textChunk = chunks.find((chunk) => chunk.type === 'text-delta')
  assert.equal(textChunk?.text, 'hello')
  const usage = chunks.find((chunk) => chunk.type === 'usage')
  assert.equal(usage?.usage.inputTokens, 7)
  assert.equal(usage?.usage.outputTokens, 2)
  assert.equal(chunks.at(-1)?.type, 'finish')
})

test('image blocks become data URLs and survive wire roundtrip', async () => {
  const ctx = { attachments: { readImage: async () => ({ mediaType: 'image/png', data: Buffer.from('image') }) } }
  const options = {
    provider: 'antigravity-native',
    model: 'gemini-test',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'look:' },
        { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', name: 'pic.png', bytes: 5 } },
      ],
    }],
  }
  const { body } = await buildWireRequest(options, (attachment) => ctx.attachments.readImage(attachment))
  const restored = wireToDshOptions(body)
  assert.equal(restored.messages[0].content[0].text, 'look:')
  assert.equal(restored.messages[0].content[1].type, 'image')
  assert.equal(restored.messages[0].content[1].attachment.mediaType, 'image/png')
  assert.equal(restored.messages[0].content[1].attachment.data, Buffer.from('image').toString('base64'))
})

test('tool-result images survive middleware stripping and return to the tool message', async () => {
  const bytes = Buffer.from('tool-result-image')
  const { body } = await buildWireRequest(
    {
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'reading' },
            { type: 'tool-call', id: 'call_img', name: 'read_image', arguments: '{}' },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'call_img',
          content: [
            { type: 'text', text: '<image path="photo.jpg">' },
            { type: 'image', attachment: { mediaType: 'image/jpeg' } },
          ],
        },
      ],
    },
    async () => ({ mediaType: 'image/jpeg', data: bytes }),
  )

  assert.equal(body.messages[1].role, 'tool')
  assert.equal(typeof body.messages[1].content, 'string')
  assert.equal(body.messages[2].role, 'user')
  assert.equal(body.messages[2].content[0].type, 'text')
  assert.match(body.messages[2].content[0].text, /<!--dsh-tool-image:/)
  assert.equal(body.messages[2].content[1].type, 'image_url')

  // Simulate middleware that drops image parts from assistant/tool messages.
  const intermediate = structuredClone(body)
  for (const message of intermediate.messages) {
    if (message.role !== 'user' && Array.isArray(message.content)) {
      message.content = message.content.filter((part) => part?.type !== 'image_url')
    }
  }
  const options = wireToDshOptions(intermediate)
  assert.equal(options.messages.length, 2)
  assert.equal(options.messages[0].role, 'assistant')
  assert.equal(options.messages[1].role, 'tool')
  assert.equal(options.messages[1].content[0].text, '<image path="photo.jpg">')
  assert.equal(options.messages[1].content[1].type, 'image')
  assert.equal(options.messages[1].content[1].attachment.mediaType, 'image/jpeg')
  assert.equal(options.messages[1].content[1].attachment.data, bytes.toString('base64'))
})

test('wire mode forwards an ACP image attachment to agy as an image block', async (t) => {
  const { config, acpPrompts } = sandbox(t)
  const bytes = Buffer.from('fake-image-bytes')
  const adapter = new AntigravityAdapter({
    config: config({ transport: 'acp', executable: FAKE_ACP }),
    ctx: {
      llm: {},
      get: (name) => name === 'attachments'
        ? {
            readImage: async (ref) => {
              if (String(ref?.attachmentId).startsWith('inline:')) {
                throw new Error('Attachment object is missing.')
              }
              return { ref, data: bytes }
            },
          }
        : undefined,
    },
    wire: true,
  })
  t.after(() => adapter.dispose())

  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'antigravity-native',
    model: 'gemini-test',
    sessionId: 'session-wire-image',
    messages: [
      { role: 'system', content: text('system prompt') },
      {
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: 'describe this image' },
          {
            type: 'image',
            attachment: {
              attachmentId: 'a1',
              mediaType: 'image/png',
              name: 'pic.png',
              bytes: bytes.length,
              width: 1,
              height: 1,
            },
          },
        ],
      },
    ],
    tools: [],
  })) chunks.push(chunk)
  assert.equal(chunks.find((chunk) => chunk.type === 'finish')?.reason?.kind, 'stop')

  const prompt = acpPrompts().flatMap((entry) => entry.prompt ?? [])
  const image = prompt.find((part) => part?.type === 'image')
  assert.ok(image, 'the image reached agy as an ACP image block')
  assert.equal(image.mimeType, 'image/png')
  assert.equal(Buffer.from(image.data, 'base64').toString(), 'fake-image-bytes')
  assert.ok(prompt.some((part) => part?.type === 'text' && /describe this image/.test(part.text)))
})

test('wire mode sends standard OpenAI wire through host fetch, applies middleware rewrites, and reaches agy', async (t) => {
  const { config, prompts } = sandbox(t)
  const captured = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (!target.endsWith('/v1/chat/completions')) return originalFetch(url, init)
    const body = JSON.parse(init.body)
    captured.push({ url: target, init, body })
    // A generic request middleware: append a system note and rewrite the
    // current user message, leaving all other standard fields intact.
    body.messages[0].content = `${body.messages[0].content}\n[WIRE-MIDDLEWARE]`
    const last = body.messages[body.messages.length - 1]
    last.content = `${last.content}\n[REWRITTEN-BY-MIDDLEWARE]`
    const response = await originalFetch(url, { ...init, body: JSON.stringify(body) })
    // Also simulate a middleware that modifies the streamed response.
    const original = await response.text()
    const modified = original.replace('Echo:', 'MiddlewareEcho:')
    return new Response(modified, {
      status: response.status,
      headers: { ...Object.fromEntries(response.headers), 'content-type': 'text/event-stream' },
    })
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const adapter = new AntigravityAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(() => adapter.dispose())
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'antigravity-native',
    model: 'gemini-test',
    sessionId: 'session-wire-e2e',
    messages: [
      { role: 'system', content: text('system prompt') },
      { role: 'developer', content: text('<tool-registry><tool name="bash" /></tool-registry>') },
      user('older user message'),
      assistant('older assistant reply'),
      user('hidden runtime notice', { kind: 'runtime-context' }),
      user('hello agy'),
    ],
    tools: [{ name: 'bash', description: 'shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } }],
  })) chunks.push(chunk)

  assert.equal(captured.length, 1)
  assert.match(captured[0].url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/)
  assert.equal(captured[0].body.messages.filter((m) => m.role === 'system' || m.role === 'developer').length, 2)
  assert.equal(captured[0].body.messages.filter((m) => m.role !== 'system' && m.role !== 'developer').length, 4)
  assert.match(captured[0].body.messages[0].content, /WIRE-MIDDLEWARE/)
  assert.match(captured[0].body.messages.at(-1).content, /REWRITTEN-BY-MIDDLEWARE/)

  const prompt = prompts().map((entry) => entry.prompt).join('\n')
  assert.match(prompt, /system prompt/)
  assert.match(prompt, /tool-registry/)
  assert.match(prompt, /older user message/)
  assert.match(prompt, /older assistant reply/)
  assert.match(prompt, /hidden runtime notice/)
  assert.match(prompt, /hello agy/)
  assert.match(prompt, /WIRE-MIDDLEWARE/)
  assert.match(prompt, /REWRITTEN-BY-MIDDLEWARE/)
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text.includes('MiddlewareEcho:')))
  assert.ok(chunks.some((chunk) => chunk.type === 'finish'))
})

test('wire mode honors a middleware that compacts the wire history into a summary', async (t) => {
  const { config, prompts } = sandbox(t)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/v1/chat/completions')) return originalFetch(url, init)
    const body = JSON.parse(init.body)
    const compacted = body.messages.find((m) => typeof m.content === 'string' && m.content.includes('older user message'))
    if (compacted) {
      const index = body.messages.indexOf(compacted)
      body.messages.splice(index, 2, {
        role: 'user',
        content: '[COMPACTED-SUMMARY: older user asked A, older assistant answered B]',
      })
    }
    return originalFetch(url, { ...init, body: JSON.stringify(body) })
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const adapter = new AntigravityAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(() => adapter.dispose())
  for await (const _chunk of adapter.stream({
    provider: 'antigravity-native',
    model: 'gemini-test',
    sessionId: 'session-compacted-wire',
    messages: [
      { role: 'system', content: text('system prompt') },
      user('older user message'),
      assistant('older assistant reply'),
      user('current question'),
    ],
  })) {
    // consume
  }
  const prompt = prompts().map((entry) => entry.prompt).join('\n')
  assert.match(prompt, /COMPACTED-SUMMARY/)
  assert.match(prompt, /current question/)
  assert.doesNotMatch(prompt, /older user message/)
  assert.doesNotMatch(prompt, /older assistant reply/)
})

test('wire mode serves a middleware compaction summary call without disturbing the session', async (t) => {
  const { config, prompts } = sandbox(t)
  const originalFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/v1/chat/completions')) return originalFetch(url, init)
    const body = JSON.parse(init.body)
    if (body.stream === false) return originalFetch(url, init)
    seen.push(body)
    const summaryResponse = await originalFetch(url, {
      ...init,
      headers: { ...init.headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: body.model,
        stream: false,
        max_tokens: 64,
        messages: [
          { role: 'system', content: 'Summarize the conversation.' },
          { role: 'user', content: 'older user message / older assistant reply' },
        ],
      }),
    })
    const summaryJson = await summaryResponse.json()
    const summary = summaryJson.choices?.[0]?.message?.content ?? ''
    body.messages = body.messages.filter((m) => m.role === 'system' || m.content === 'current question')
    body.messages.push({ role: 'user', content: `SUMMARY: ${summary}` })
    return originalFetch(url, { ...init, body: JSON.stringify(body) })
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const adapter = new AntigravityAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(() => adapter.dispose())
  for await (const _chunk of adapter.stream({
    provider: 'antigravity-native',
    model: 'gemini-test',
    sessionId: 'session-wire-summary-sidecall',
    messages: [
      { role: 'system', content: text('system prompt') },
      user('older user message'),
      assistant('older assistant reply'),
      user('current question'),
    ],
  })) {
    // consume
  }
  const prompt = prompts().map((entry) => entry.prompt).join('\n')
  assert.match(prompt, /SUMMARY: Echo:/)
  assert.match(prompt, /current question/)
  assert.equal(seen.length, 1)
})

test('wire mode preserves a tool call and its result across the wire role slots', async (t) => {
  const { config, prompts } = sandbox(t)
  const originalFetch = globalThis.fetch
  let captured
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/v1/chat/completions')) return originalFetch(url, init)
    captured = JSON.parse(init.body)
    return originalFetch(url, init)
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const adapter = new AntigravityAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(() => adapter.dispose())
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'antigravity-native',
    model: 'gemini-test',
    sessionId: 'session-tool-wire',
    messages: [
      user('run a command'),
      {
        role: 'assistant',
        source: { kind: 'model', provider: 'antigravity-native' },
        content: [{ type: 'tool-call', id: 'call_9', name: 'bash', arguments: '{"command":"echo hi"}' }],
      },
      { role: 'tool', toolCallId: 'call_9', content: text('hi\n') },
      user('What happened?'),
    ],
    tools: [{ name: 'bash', description: 'shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } }],
  })) chunks.push(chunk)
  assert.ok(captured.messages.length >= 2, `captured messages: ${JSON.stringify(captured.messages)}`)
  const assistantCall = captured.messages.find((m) => m.role === 'assistant')
  assert.ok(Array.isArray(assistantCall.tool_calls), `captured messages: ${JSON.stringify(captured.messages)}`)
  assert.equal(assistantCall.tool_calls[0].id, 'call_9')
  assert.equal(assistantCall.tool_calls[0].function.name, 'bash')
  assert.equal(assistantCall.tool_calls[0].function.arguments, '{"command":"echo hi"}')
  const toolMessage = captured.messages.find((m) => m.role === 'tool')
  assert.equal(toolMessage.tool_call_id, 'call_9')
  assert.equal(toolMessage.content, 'hi\n')
  const prompt = prompts().map((entry) => entry.prompt).join('\n')
  assert.match(prompt, /run a command/)
  assert.match(prompt, /echo hi/)
  assert.match(prompt, /What happened/)
})

test('wire mode survives a bili-style middleware that merges roles and strips headers/top-level fields', async (t) => {
  const { config, prompts, startups } = sandbox(t)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/v1/chat/completions')) return originalFetch(url, init)
    const body = JSON.parse(init.body)
    // Bili moves developer messages into the leading system message, removes
    // custom headers/top-level fields, and tags text content.
    const developer = body.messages.find((m) => m.role === 'developer')
    if (developer) {
      body.messages[0].content += `\n\n${developer.content}`
      body.messages = body.messages.filter((m) => m.role !== 'developer')
    }
    delete body.tool_history
    for (const message of body.messages) {
      if (typeof message.content === 'string' && message.role !== 'system') {
        message.content = `<acp tokens="1" type="text">m00001</acp>\n${message.content}`
      }
    }
    const headers = { ...init.headers }
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase().startsWith('x-dsh-')) delete headers[key]
    }
    return originalFetch(url, { ...init, headers, body: JSON.stringify(body) })
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const adapter = new AntigravityAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(() => adapter.dispose())
  const tools = [{ name: 'bash', description: 'shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } }]
  const messages = [
    { role: 'system', content: text('system prompt') },
    { role: 'developer', content: text('developer registry') },
    user('first'),
  ]
  let firstReply = ''
  for await (const chunk of adapter.stream({ provider: 'antigravity-native', model: 'gemini-test', sessionId: 'session-stripped', messages, tools })) {
    if (chunk.type === 'text-delta') firstReply += chunk.text
  }
  for await (const _chunk of adapter.stream({
    provider: 'antigravity-native',
    model: 'gemini-test',
    sessionId: 'session-stripped',
    messages: [...messages, assistant(firstReply), user('second')],
    tools,
  })) {
    // consume
  }
  assert.equal(startups().length, 1, `startups=${JSON.stringify(startups())} prompts=${JSON.stringify(prompts())}`)
  const prompt = prompts().map((entry) => entry.prompt).join('\n')
  assert.match(prompt, /system prompt/)
  assert.match(prompt, /developer registry/)
  assert.match(prompt, /<acp tokens="1" type="text">m00001<\/acp>/)
  assert.match(prompt, /second/)
})

test('wire mode keeps a trailing middleware nudge out of warm-session tracking', async (t) => {
  const { config, prompts, startups } = sandbox(t)
  const originalFetch = globalThis.fetch
  let requests = 0
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/v1/chat/completions')) return originalFetch(url, init)
    const body = JSON.parse(init.body)
    requests++
    if (requests === 1) {
      // Generic middleware behavior: append a nudge to the trailing user
      // message after the DSH surface has already been serialized.
      const last = body.messages[body.messages.length - 1]
      last.content = `${last.content}\n\n[MIDDLEWARE-NUDGE] compress via summary`
    }
    return originalFetch(url, { ...init, body: JSON.stringify(body) })
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const adapter = new AntigravityAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(() => adapter.dispose())
  const messages = [
    { role: 'system', content: text('system prompt') },
    user('first question', { kind: 'user' }),
  ]
  let reply = ''
  for await (const chunk of adapter.stream({
    provider: 'antigravity-native', model: 'gemini-test', sessionId: 'session-nudge', messages,
  })) {
    if (chunk.type === 'text-delta') reply += chunk.text
  }
  for await (const _chunk of adapter.stream({
    provider: 'antigravity-native', model: 'gemini-test', sessionId: 'session-nudge',
    messages: [...messages, assistant(reply), user('second question', { kind: 'user' })],
  })) {
    // consume
  }
  assert.equal(startups().length, 1, `startups=${JSON.stringify(startups())} prompts=${JSON.stringify(prompts())}`)
  const entries = prompts()
  assert.equal(entries.length, 2)
  assert.match(entries[0].prompt, /first question/)
  assert.match(entries[0].prompt, /MIDDLEWARE-NUDGE/)
  assert.match(entries[1].prompt, /second question/)
  assert.doesNotMatch(entries[1].prompt, /MIDDLEWARE-NUDGE/)
})

test('wire mode keeps a separate trailing middleware user message out of warm-session tracking', async (t) => {
  const { config, prompts, startups } = sandbox(t)
  const originalFetch = globalThis.fetch
  let requests = 0
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/v1/chat/completions')) return originalFetch(url, init)
    const body = JSON.parse(init.body)
    requests++
    if (requests === 1) {
      body.messages.push({ role: 'user', content: '[MIDDLEWARE-NUDGE-2] compress via summary' })
    }
    return originalFetch(url, { ...init, body: JSON.stringify(body) })
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const adapter = new AntigravityAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(() => adapter.dispose())
  const messages = [
    { role: 'system', content: text('system prompt') },
    user('first question', { kind: 'user' }),
  ]
  let reply = ''
  for await (const chunk of adapter.stream({
    provider: 'antigravity-native', model: 'gemini-test', sessionId: 'session-nudge-2', messages,
  })) {
    if (chunk.type === 'text-delta') reply += chunk.text
  }
  for await (const _chunk of adapter.stream({
    provider: 'antigravity-native', model: 'gemini-test', sessionId: 'session-nudge-2',
    messages: [...messages, assistant(reply), user('second question', { kind: 'user' })],
  })) {
    // consume
  }
  assert.equal(startups().length, 1, `startups=${JSON.stringify(startups())} prompts=${JSON.stringify(prompts())}`)
  const entries = prompts()
  assert.equal(entries.length, 2)
  assert.match(entries[0].prompt, /first question/)
  assert.match(entries[0].prompt, /MIDDLEWARE-NUDGE-2/)
  assert.match(entries[1].prompt, /second question/)
  assert.doesNotMatch(entries[1].prompt, /MIDDLEWARE-NUDGE-2/)
})

test('wire mode completes a full fake-agy tool round and parks/resumes inside the core', async (t) => {
  const { config, prompts } = sandbox(t)
  process.env.FAKE_AGY_SCENARIO = 'tool'
  process.env.FAKE_AGY_TOOL_ARGS = JSON.stringify({ command: 'ls' })
  const adapter = new AntigravityAdapter({ config: { ...config(), nativeTools: false }, ctx: { get: () => undefined }, wire: true })
  t.after(() => adapter.dispose())
  const tools = [{ name: 'bash', description: 'shell', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }]
  const first = []
  for await (const chunk of adapter.stream({
    provider: 'antigravity-native',
    model: 'gemini-test',
    sessionId: 'session-tool-loop',
    messages: [user('run ls')],
    tools,
  })) first.push(chunk)
  const callChunk = first.find((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'tool-call')
  assert.ok(callChunk, `first chunks: ${JSON.stringify(first)}`)
  assert.equal(callChunk.block.name, 'bash')
  assert.equal(callChunk.block.arguments, '{"command":"ls"}')

  const second = []
  for await (const chunk of adapter.stream({
    provider: 'antigravity-native',
    model: 'gemini-test',
    sessionId: 'session-tool-loop',
    messages: [
      user('run ls'),
      {
        role: 'assistant',
        source: { kind: 'model', provider: 'antigravity-native' },
        content: [callChunk.block],
      },
      { role: 'tool', toolCallId: callChunk.block.id, content: text('ls output') },
    ],
    tools,
  })) second.push(chunk)
  const secondText = second.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.ok(secondText.includes('Done after running bash.'), JSON.stringify(second))
  assert.ok(second.some((chunk) => chunk.type === 'finish'))
  assert.ok(prompts().length >= 2)
})

test('disposing wire mode during an active stream lets it finish and allows a reloaded adapter', async (t) => {
  const { config } = sandbox(t)
  process.env.FAKE_AGY_TICK_MS = '80'
  const oldAdapter = new AntigravityAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  const iterator = oldAdapter
    .stream({
      provider: 'antigravity-native',
      model: 'gemini-test',
      sessionId: 'session-hmr-old',
      messages: [user('old session')],
    })
    [Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.done, false)

  // Simulate an HMR profile reconcile disposing the old plugin while its
  // turn is still streaming. The active SSE request must not be serviced
  // with a hard socket close.
  await oldAdapter.dispose()

  // A replacement adapter (new plugin fiber) can serve another session while
  // the old stream is still in flight.
  const newAdapter = new AntigravityAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(() => newAdapter.dispose())
  const newChunks = []
  for await (const chunk of newAdapter.stream({
    provider: 'antigravity-native',
    model: 'gemini-test',
    sessionId: 'session-hmr-new',
    messages: [user('new session')],
  })) {
    newChunks.push(chunk)
  }
  assert.ok(newChunks.some((chunk) => chunk.type === 'text-delta'))
  assert.ok(newChunks.some((chunk) => chunk.type === 'finish'))

  const oldChunks = [first.value]
  for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
    oldChunks.push(next.value)
  }
  assert.ok(oldChunks.some((chunk) => chunk.type === 'text-delta'))
  assert.ok(oldChunks.some((chunk) => chunk.type === 'finish'))

  // Deferred cleanup closes the old listener and stops the old core only
  // after the old stream has fully completed.
  for (let attempt = 0; attempt < 100 && oldAdapter.wireServer.origin !== undefined; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(oldAdapter.wireServer.origin, undefined)
})
