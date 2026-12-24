/** Unit tests for lab-native tool priority filtering in dsh-antigravity-native. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DSH_OVERLAPPING_TOOLS, selectBridgeTools } from '../lib/tools.js'

const ALL_TOOLS = [
  { name: 'bash' },
  { name: 'read' },
  { name: 'write' },
  { name: 'edit' },
  { name: 'glob' },
  { name: 'grep' },
  { name: 'read_image' },
  { name: 'working_directory' },
  { name: 'cu_screenshot' },
  { name: 'cu_mouse' },
  { name: 'rw_exec' },
  { name: 'notion_search' },
  { name: 'ask_user_question' },
  { name: 'create_goal' },
  { name: 'get_goal' },
  { name: 'update_goal' },
  { name: 'subagent' },
  { name: 'list_subagent_models' },
  { name: 'web_search' },
  { name: 'web_fetch' },
  { name: 'mcp__Roblox_Studio__execute_luau' },
]

test('selectBridgeTools suppresses overlapping DSH core tools in plugins mode and keeps plugin and harness tools', () => {
  const names = selectBridgeTools(ALL_TOOLS, { bridgeTools: 'plugins' }).map((t) => t.name)
  for (const suppressed of DSH_OVERLAPPING_TOOLS) {
    assert.equal(names.includes(suppressed), false, `expected overlapping tool "${suppressed}" to be suppressed`)
  }
  for (const kept of [
    'cu_screenshot',
    'cu_mouse',
    'rw_exec',
    'notion_search',
    'ask_user_question',
    'create_goal',
    'get_goal',
    'update_goal',
    'subagent',
    'list_subagent_models',
    'web_search',
    'web_fetch',
    'mcp__Roblox_Studio__execute_luau',
  ]) {
    assert.equal(names.includes(kept), true, `expected non-overlapping tool "${kept}" to stay bridged`)
  }
})

test('selectBridgeTools honors bridgeToolNames exceptions, coreTools override, and boolean modes', () => {
  const withException = selectBridgeTools(ALL_TOOLS, {
    bridgeTools: 'plugins',
    bridgeToolNames: ['bash'],
  }).map((t) => t.name)
  assert.equal(withException.includes('bash'), true)
  assert.equal(withException.includes('read'), false)

  const customCore = selectBridgeTools(ALL_TOOLS, {
    bridgeTools: 'plugins',
    coreTools: ['bash', 'web_fetch'],
  }).map((t) => t.name)
  assert.equal(customCore.includes('bash'), false)
  assert.equal(customCore.includes('web_fetch'), false)
  assert.equal(customCore.includes('read'), true)

  assert.equal(selectBridgeTools(ALL_TOOLS, { bridgeTools: true }).length, ALL_TOOLS.length)
  assert.deepEqual(selectBridgeTools(ALL_TOOLS, { bridgeTools: false }), [])
})
