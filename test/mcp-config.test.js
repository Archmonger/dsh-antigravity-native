/** Unit tests for the MCP config entry management. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HarnessMcpConfig } from '../lib/mcp-config.js'
import { SERVER_NAME } from '../lib/tools.js'

function tempFile(t, content) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-mcp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'mcp_config.json')
  if (content !== undefined) writeFileSync(path, content)
  return path
}

test('install creates the file when it did not exist', (t) => {
  const path = tempFile(t)
  const config = new HarnessMcpConfig(path)
  config.install()
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(parsed.mcpServers[SERVER_NAME])
  assert.equal(parsed.mcpServers[SERVER_NAME].args.length, 1)
  assert.equal(parsed.mcpServers[SERVER_NAME].timeoutSeconds, -1)
  config.uninstall()
  assert.equal(existsSync(path), false, 'a file we created is removed again')
})

test('install preserves existing servers and uninstall restores the file', (t) => {
  const original = JSON.stringify({ mcpServers: { other: { command: 'x' } }, extra: true }, null, 2)
  const path = tempFile(t, original)
  const config = new HarnessMcpConfig(path)
  config.install()
  const installed = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(installed.mcpServers.other, { command: 'x' })
  assert.ok(installed.mcpServers[SERVER_NAME])
  assert.equal(installed.extra, true)
  config.uninstall()
  assert.equal(readFileSync(path, 'utf8'), original, 'the previous content is restored byte for byte')
})

test('install is idempotent and uninstall without install does nothing', (t) => {
  const path = tempFile(t, JSON.stringify({ mcpServers: {} }))
  const config = new HarnessMcpConfig(path)
  config.install()
  const once = readFileSync(path, 'utf8')
  config.install()
  assert.equal(readFileSync(path, 'utf8'), once)
  config.uninstall()
  config.uninstall()
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).mcpServers[SERVER_NAME], undefined)
})

test('install leaves an unparseable file alone', (t) => {
  const path = tempFile(t, 'not json {')
  const config = new HarnessMcpConfig(path)
  config.install()
  assert.equal(readFileSync(path, 'utf8'), 'not json {')
  config.uninstall()
  assert.equal(readFileSync(path, 'utf8'), 'not json {')
})

test('install keeps an existing identical entry without rewriting', (t) => {
  const path = tempFile(t)
  const first = new HarnessMcpConfig(path)
  first.install()
  const content = readFileSync(path, 'utf8')
  const second = new HarnessMcpConfig(path)
  second.install()
  assert.equal(readFileSync(path, 'utf8'), content)
  second.uninstall()
  first.uninstall()
})