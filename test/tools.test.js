/** Unit tests for the tool-name mapping and the call registry. */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PendingTools,
  PREFIX,
  SERVER_NAME,
  harnessArgumentsOf,
  harnessNameOf,
  mcpResult,
  shortName,
  stripAgyMetaArgs,
} from '../lib/tools.js'

const TOOLS = [
  { name: 'bash' },
  { name: 'read_file' },
  { name: 'a-very-long-tool-name-that-stays-under-the-limit-because-it-is' },
]

test('shortName keeps plain names and digests long or unsafe ones', () => {
  assert.equal(shortName('bash'), 'bash')
  const long = 'x'.repeat(80)
  const short = shortName(long)
  assert.ok(
    short.length <= 64 - PREFIX.length - 9,
    `short name must leave room for agy's mcp_<server>_<8 hex>_ prefix, got ${short.length}`,
  )
  assert.ok(`${PREFIX}1234abcd_${short}`.length <= 64, 'agy native name must fit 64 chars')
  assert.match(short, /^[a-zA-Z0-9_-]+$/)
  assert.notEqual(shortName(long), shortName(`${long}y`), 'different inputs must not collide')
})

test('harnessNameOf maps the eager native name', () => {
  const reported = `${PREFIX}bash`
  assert.equal(harnessNameOf(reported, undefined, TOOLS), 'bash')
})

test('harnessNameOf maps the agy instance-prefixed native name', () => {
  // agy names MCP servers with an 8-hex instance suffix before building the
  // native tool declaration, so eager calls arrive as mcp_dsh-harness_<hash>_<tool>.
  assert.equal(harnessNameOf(`${PREFIX}26939893_bash`, undefined, TOOLS), 'bash')
  assert.equal(harnessNameOf(`${PREFIX}26939893_not_offered`, undefined, TOOLS), undefined)
})

test('harnessNameOf maps a non-builtin bare name but not a builtin collision', () => {
  assert.equal(harnessNameOf('bash', undefined, TOOLS), 'bash')
  assert.equal(harnessNameOf('read_file', undefined, TOOLS), undefined, 'bare read_file could be agy builtin')
  assert.equal(harnessNameOf(`${PREFIX}read_file`, undefined, TOOLS), 'read_file', 'prefixed read_file is ours')
})

test('harnessNameOf parses the lazy dispatcher arguments', () => {
  const parameters = { serverName: SERVER_NAME, toolName: 'bash', arguments: { command: 'ls' } }
  assert.equal(harnessNameOf('call_mcp_tool', parameters, TOOLS), 'bash')
  // Alternative field spellings a build might use.
  assert.equal(harnessNameOf('call_mcp_tool', { tool: 'read_file' }, TOOLS), 'read_file')
  assert.equal(harnessNameOf('call_mcp_tool', { name: 'bash' }, TOOLS), 'bash')
})

test('harnessNameOf parses the real agy dispatcher spelling', () => {
  // agy 1.5.30 reports the lazy call with capitalized parameter keys.
  const parameters = { Arguments: { command: 'ls' }, ServerName: SERVER_NAME, ToolName: 'bash' }
  assert.equal(harnessNameOf('call_mcp_tool', parameters, TOOLS), 'bash')
})

test('harnessNameOf rejects a dispatcher call aimed at another server', () => {
  // The guard must not claim a same-named tool of a foreign MCP server.
  const parameters = { Arguments: {}, ServerName: 'some-other-server', ToolName: 'bash' }
  assert.equal(harnessNameOf('call_mcp_tool', parameters, TOOLS), undefined)
  assert.equal(harnessNameOf('call_mcp_tool', { serverName: 'other', toolName: 'bash' }, TOOLS), undefined)
})

test('harnessNameOf rejects built-ins and unknown tools', () => {
  assert.equal(harnessNameOf('read_url', undefined, TOOLS), undefined)
  assert.equal(harnessNameOf(`${PREFIX}not_offered`, undefined, TOOLS), undefined)
  assert.equal(harnessNameOf('call_mcp_tool', { toolName: 'not_offered' }, TOOLS), undefined)
  assert.equal(harnessNameOf('call_mcp_tool', undefined, TOOLS), undefined)
})

test('harnessArgumentsOf unwraps the lazy dispatcher payload', () => {
  // The real agy 1.5.30 spelling nests the tool's arguments under `Arguments`.
  assert.deepEqual(
    harnessArgumentsOf('call_mcp_tool', { Arguments: { command: 'ls' }, ServerName: SERVER_NAME, ToolName: 'bash' }),
    { command: 'ls' },
  )
  // Alternative spellings a build might use, including a JSON string payload.
  assert.deepEqual(harnessArgumentsOf('call_mcp_tool', { arguments: { text: 'hi' } }), { text: 'hi' })
  assert.deepEqual(harnessArgumentsOf('call_mcp_tool', { args: { text: 'hi' } }), { text: 'hi' })
  assert.deepEqual(harnessArgumentsOf('call_mcp_tool', { Arguments: '{"text":"hi"}' }), { text: 'hi' })
  // A dispatcher call without a payload still reaches the tool with empty
  // arguments; the required-field checks belong to the harness tool itself.
  assert.deepEqual(harnessArgumentsOf('call_mcp_tool', { ServerName: SERVER_NAME, ToolName: 'bash' }), {})
  // An unparseable payload must not take the stream down.
  assert.equal(harnessArgumentsOf('call_mcp_tool', { Arguments: '{not json' }), undefined)
})

test('harnessArgumentsOf passes eager and bare calls through untouched', () => {
  assert.deepEqual(harnessArgumentsOf('mcp_dsh-harness_bash', { command: 'ls' }), { command: 'ls' })
  assert.deepEqual(harnessArgumentsOf('bash', { command: 'ls' }), { command: 'ls' })
  assert.equal(harnessArgumentsOf('bash', undefined), undefined)
})

test('stripAgyMetaArgs removes agy UI metadata unless the tool schema declares it', () => {
  const read = { name: 'read', parameters: { properties: { file_path: { type: 'string' } } } }
  assert.deepEqual(
    stripAgyMetaArgs({ file_path: '/etc/hostname', toolSummary: 'Read /etc/hostname' }, read),
    { file_path: '/etc/hostname' },
  )
  assert.deepEqual(
    stripAgyMetaArgs({ file_path: '/a', toolAction: 'read', toolSummary: 'x' }, read),
    { file_path: '/a' },
  )
  const ownSchema = { name: 'note', parameters: { properties: { toolSummary: { type: 'string' } } } }
  assert.deepEqual(stripAgyMetaArgs({ toolSummary: 'my own field' }, ownSchema), { toolSummary: 'my own field' })
})

test('PendingTools resolves an announcement that precedes the call', async () => {
  const pending = new PendingTools()
  pending.expect('id-1', 'bash')
  assert.equal(pending.busy, true)
  const call = pending.call('bash')
  pending.resolve('id-1', { content: [{ type: 'text', text: 'ok' }] })
  assert.deepEqual(await call, { content: [{ type: 'text', text: 'ok' }] })
  assert.equal(pending.busy, false)
})

test('PendingTools.rejecting answers calls immediately without parking', async () => {
  const pending = new PendingTools()
  pending.rejecting = true
  const result = await pending.call('bash', { command: 'echo hi' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /Tools are unavailable while Antigravity replays/)
  assert.equal(pending.busy, false)
})

test('PendingTools resolves a call that precedes the announcement', async () => {
  const pending = new PendingTools()
  const call = pending.call('bash')
  await new Promise((resolve) => setTimeout(resolve, 10))
  pending.expect('id-1', 'bash')
  pending.resolve('id-1', { content: [{ type: 'text', text: 'ok' }] })
  assert.deepEqual(await call, { content: [{ type: 'text', text: 'ok' }] })
})

test('PendingTools matches repeated calls to one tool first-in-first-out', async () => {
  const pending = new PendingTools()
  pending.expect('id-1', 'bash')
  pending.expect('id-2', 'bash')
  const first = pending.call('bash')
  const second = pending.call('bash')
  pending.resolve('id-2', { content: [{ type: 'text', text: 'second' }] })
  pending.resolve('id-1', { content: [{ type: 'text', text: 'first' }] })
  // The first dispatch claims the first announcement, whatever the resolve order.
  assert.deepEqual(await first, { content: [{ type: 'text', text: 'first' }] })
  assert.deepEqual(await second, { content: [{ type: 'text', text: 'second' }] })
})

test('PendingTools matches parallel same-name calls by arguments, not arrival order', async () => {
  const pending = new PendingTools()
  // The stream announces A then B; the MCP requests arrive B then A. Matching
  // by name alone would hand B's result to A and return mismatched file data.
  pending.expect('id-a', 'read', { file_path: '/a.txt' })
  pending.expect('id-b', 'read', { file_path: '/b.txt' })
  const callB = pending.call('read', { file_path: '/b.txt' })
  const callA = pending.call('read', { file_path: '/a.txt' })
  pending.resolve('id-a', { content: [{ type: 'text', text: 'A' }] })
  pending.resolve('id-b', { content: [{ type: 'text', text: 'B' }] })
  assert.deepEqual(await callA, { content: [{ type: 'text', text: 'A' }] })
  assert.deepEqual(await callB, { content: [{ type: 'text', text: 'B' }] })
})

test('PendingTools waits for the matching announcement when requests arrive early', async () => {
  const pending = new PendingTools()
  const callB = pending.call('read', { file_path: '/b.txt' })
  pending.expect('id-a', 'read', { file_path: '/a.txt' })
  // A is announced but the waiting request is for B; it must not take A.
  pending.expect('id-b', 'read', { file_path: '/b.txt' })
  pending.resolve('id-b', { content: [{ type: 'text', text: 'B' }] })
  pending.resolve('id-a', { content: [{ type: 'text', text: 'A' }] })
  assert.deepEqual(await callB, { content: [{ type: 'text', text: 'B' }] })
})

test('PendingTools.clear answers parked handlers and forgets them', async () => {
  const pending = new PendingTools()
  pending.expect('id-1', 'bash')
  const call = pending.call('bash')
  pending.clear()
  const result = await call
  assert.equal(result.isError, true)
  assert.equal(pending.busy, false)
})

test('PendingTools.expect rejects a mismatched re-announcement', () => {
  const pending = new PendingTools()
  pending.expect('id-1', 'bash')
  assert.throws(() => pending.expect('id-1', 'read_file'), /mismatched/)
})

test('PendingTools.resolve on an unknown id throws', () => {
  const pending = new PendingTools()
  assert.throws(() => pending.resolve('nope', {}), /no waiting/)
})

test('mcpResult maps text and images, placeholders otherwise', async () => {
  const mapped = await mcpResult(
    { content: [{ type: 'text', text: 'hi' }, { type: 'image', attachment: { id: 'a' } }] },
    async () => ({ mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) }),
  )
  assert.equal(mapped.content[0].text, 'hi')
  assert.equal(mapped.content[1].type, 'image')
  assert.equal(mapped.content[1].mimeType, 'image/png')
  const withoutReader = await mcpResult({ content: [{ type: 'image', attachment: {} }] }, undefined)
  assert.equal(withoutReader.content[0].text, '[image result]')
  const empty = await mcpResult({ content: [] }, undefined)
  assert.equal(empty.content[0].text, '(no output)')
  const failed = await mcpResult({ content: [{ type: 'text', text: 'x' }], isError: true }, undefined)
  assert.equal(failed.isError, true)
})
