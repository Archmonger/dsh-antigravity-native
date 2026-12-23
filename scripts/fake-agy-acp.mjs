#!/usr/bin/env node
/**
 * A stand-in for `agy acp`, faithful to the Agent Client Protocol surface the
 * plugin's ACP transport speaks.
 *
 * It is NOT Antigravity; it exists so the full park/resume loop can be tested
 * offline. It implements:
 *
 * - the JSON-RPC handshake: `initialize`, `session/new` (registering the
 *   harness MCP bridge), `session/set_model`, `session/set_config_option`;
 * - one turn per `session/prompt`: `agent_thought_chunk` notifications (the
 *   thinking the stream-json transport never carries), `agent_message_chunk`,
 *   `tool_call` / `tool_call_update`, and one terminal response with
 *   conversation-cumulative usage, preceded — as the real agy does every few
 *   seconds — by `usage_update` notifications carrying `used`/`size` plus the
 *   same cumulative report under `_meta.antigravity.turnUsage`;
 * - the permission gate: `session/request_permission` before a harness tool
 *   dispatch, answered by the client;
 * - the MCP client side: when a scenario calls a harness tool it connects to
 *   `DSH_ANTIGRAVITY_SOCKET`, performs the MCP initialize handshake, issues
 *   `tools/call`, then BLOCKS on the response exactly like a real agy dispatch
 *   does — which is what parks the turn and makes resume testable.
 *
 * Scenario selection via `FAKE_ACP_SCENARIO`: `thought` (default), `tool`.
 * The tool called is `FAKE_ACP_TOOL` (default `bash`); arguments travel as
 * JSON in `FAKE_ACP_TOOL_ARGS`. Protocol calls are recorded to
 * `FAKE_ACP_STARTUPS`, one JSON object per line.
 *
 * @module dsh-antigravity-native/scripts/fake-agy-acp
 */

import { connect } from 'node:net'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SCENARIO = process.env.FAKE_ACP_SCENARIO ?? 'thought'
const TOOL = process.env.FAKE_ACP_TOOL ?? 'bash'
const TOOL_ARGS = (() => {
  try {
    return JSON.parse(process.env.FAKE_ACP_TOOL_ARGS ?? '{}')
  } catch {
    return {}
  }
})()
const STATE_DIR = process.env.FAKE_ACP_STATE
const STARTUPS_OUT = process.env.FAKE_ACP_STARTUPS
/** Optional NDJSON log of every session/prompt content list this fake receives. */
const PROMPTS_OUT = process.env.FAKE_ACP_PROMPTS
/** Optional NDJSON log of every MCP tool result returned to agy. */
const TOOL_RESULTS_OUT = process.env.FAKE_ACP_TOOL_RESULTS
let SOCKET = process.env.DSH_ANTIGRAVITY_SOCKET
let TOKEN = process.env.DSH_ANTIGRAVITY_TOKEN
const TICK_MS = Number(process.env.FAKE_ACP_TICK_MS ?? '1')
const FAIL_PROMPT = Number(process.env.FAKE_ACP_FAIL_PROMPT ?? '0')

if (STATE_DIR !== undefined) mkdirSync(STATE_DIR, { recursive: true })
if (STARTUPS_OUT !== undefined) mkdirSync(dirname(STARTUPS_OUT), { recursive: true })

/** The launch argv, so tests can assert the flags the adapter passed. */
if (STARTUPS_OUT !== undefined) {
  appendFileSync(
    STARTUPS_OUT,
    `${JSON.stringify({
      method: 'argv',
      argv: process.argv.slice(2),
      envSocket: process.env.DSH_ANTIGRAVITY_SOCKET !== undefined,
      envToken: process.env.DSH_ANTIGRAVITY_TOKEN !== undefined,
    })}\n`,
  )
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function captureMcpServers(servers) {
  const harness = (Array.isArray(servers) ? servers : []).find((server) => server?.name === 'dsh-harness')
  const env = harness?.env
  if (typeof env?.DSH_ANTIGRAVITY_SOCKET === 'string') SOCKET = env.DSH_ANTIGRAVITY_SOCKET
  if (typeof env?.DSH_ANTIGRAVITY_TOKEN === 'string') TOKEN = env.DSH_ANTIGRAVITY_TOKEN
}

let current = undefined
let conversations = 0
let permissions = 0
let prompts = 0
let currentModel = 'gemini-4-neon'
const FAMILIES = {
  'gemini-4-neon': { name: 'Gemini 4 Neon', levels: ['low', 'medium', 'high', 'xhigh'] },
  'gemini-4-carbon': { name: 'Gemini 4 Carbon', levels: ['low', 'medium', 'high'] },
}
const AVAILABLE_MODELS = []
for (const [base, family] of Object.entries(FAMILIES)) {
  for (const level of family.levels) {
    AVAILABLE_MODELS.push({
      modelId: `${base}-${level}`,
      name: `${family.name} (${level === 'xhigh' ? 'XHigh' : level.charAt(0).toUpperCase() + level.slice(1)})`,
    })
  }
}
function thoughtLevels(base) {
  return (FAMILIES[base]?.levels ?? []).map((level) => ({ value: level, name: level }))
}
function sessionInfo(sessionId) {
  return {
    sessionId,
    models: { availableModels: AVAILABLE_MODELS, currentModelId: `${currentModel}-high` },
    configOptions: [
      {
        id: 'model',
        options: Object.entries(FAMILIES).map(([base, family]) => ({ value: base, name: family.name })),
      },
      { id: 'thought_level', options: thoughtLevels(currentModel) },
    ],
    modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
  }
}
/** Permission request id -> the resolver of its allow/deny decision. */
const pendingPermissions = new Map()

function record(entry) {
  if (STARTUPS_OUT !== undefined) appendFileSync(STARTUPS_OUT, `${JSON.stringify(entry)}\n`)
}

function send(object) {
  process.stdout.write(`${JSON.stringify(object)}\n`)
}

function reply(id, value) {
  send({ jsonrpc: '2.0', id, result: value })
}

function update(sessionUpdate, extra) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: current, update: { sessionUpdate, ...extra } } })
}

function thought(text, messageId) {
  update('agent_thought_chunk', { content: { type: 'text', text }, messageId })
}

function message(text, messageId) {
  update('agent_message_chunk', { content: { type: 'text', text }, messageId })
}

/** Minimal MCP client over the Unix socket: initialize, then call one tool. */
async function mcpCall(toolName, toolArgs) {
  if (SOCKET === undefined) throw new Error('fake-agy-acp: DSH_ANTIGRAVITY_SOCKET is not set but the scenario needs a tool call')
  if (TOKEN === undefined) throw new Error('fake-agy-acp: DSH_ANTIGRAVITY_TOKEN is not set but the scenario needs a tool call')
  const socket = connect(SOCKET)
  const pending = new Map()
  let buffer = ''
  let nextId = 0
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf('\n')
      if (line.length === 0) continue
      const message = JSON.parse(line)
      if (message.id !== undefined && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id)
        pending.delete(message.id)
        if (message.error !== undefined) reject(new Error(message.error.message ?? 'MCP error'))
        else resolve(message.result)
      }
    }
  })
  await new Promise((resolve, reject) => {
    socket.once('connect', () => {
      socket.write(`AUTH ${TOKEN}\n`)
      resolve()
    })
    socket.once('error', reject)
  })
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      setTimeout(() => reject(new Error(`MCP ${method} timed out`)), 60_000).unref?.()
    })
  await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'fake-agy-acp', version: '1.0.0' },
  })
  socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  const result = await request('tools/call', { name: toolName, arguments: toolArgs })
  socket.end()
  if (TOOL_RESULTS_OUT !== undefined) {
    mkdirSync(dirname(TOOL_RESULTS_OUT), { recursive: true })
    appendFileSync(TOOL_RESULTS_OUT, `${JSON.stringify({ result })}\n`)
  }
  return result
}

/** Ask the client whether the tool may run, and wait for the answer. */
function requestPermission(toolCall) {
  return new Promise((resolve) => {
    const id = `perm-${++permissions}`
    pendingPermissions.set(id, resolve)
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId: current,
        toolCall,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    })
  })
}

const USAGE = { inputTokens: 600, outputTokens: 41, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 9, totalTokens: 641 }
const THOUGHT_USAGE = { inputTokens: 100, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 7, totalTokens: 120 }
/**
 * Cumulative across the internal LLM calls of one `session/prompt`, like the
 * real agent's `_meta.antigravity.turnUsage`. Reset at every new prompt.
 */
const cumulative = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0 }

/** Push one mid-turn `usage_update`, mirroring agy's live context report. */
function usageUpdate(patch) {
  for (const key of Object.keys(patch)) cumulative[key] += patch[key]
  update('usage_update', {
    used: cumulative.inputTokens + cumulative.cachedReadTokens + cumulative.outputTokens,
    size: 1048576,
    _meta: { antigravity: { turnUsage: { ...cumulative } } },
  })
}

async function runPrompt(id) {
  for (const key of Object.keys(cumulative)) cumulative[key] = 0
  const firstPrompt = prompts++ === 0
  thought('Thinking about the request.', 'step-1')
  await sleep(TICK_MS)
  usageUpdate(THOUGHT_USAGE)
  if (SCENARIO === 'tool' && firstPrompt) {
    const toolCall = {
      toolCallId: 'call-1',
      name: `mcp_dsh-harness_${TOOL}`,
      args: TOOL_ARGS,
      status: 'pending',
      kind: 'execute',
      title: `MCP Tool ${TOOL}`,
    }
    update('tool_call', toolCall)
    await sleep(TICK_MS)
    const allowed = await requestPermission(toolCall)
    if (!allowed) {
      reply(id, { stopReason: 'end_turn', usage: THOUGHT_USAGE })
      return
    }
    update('tool_call_update', { toolCallId: 'call-1', status: 'in_progress' })
    // BLOCKS on the harness's answer, exactly like a real agy dispatch: this
    // silence is what parks the turn.
    const result = await mcpCall(TOOL, TOOL_ARGS)
    update('tool_call_update', {
      toolCallId: 'call-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(result) } }],
    })
    usageUpdate({ inputTokens: USAGE.inputTokens - cumulative.inputTokens, outputTokens: USAGE.outputTokens - cumulative.outputTokens, thoughtTokens: USAGE.thoughtTokens - cumulative.thoughtTokens, totalTokens: USAGE.totalTokens - cumulative.totalTokens })
    message(`Done after running ${TOOL}.`, 'step-3')
    reply(id, { stopReason: 'end_turn', usage: USAGE })
    return
  }
  if (SCENARIO === 'tool-pair' && firstPrompt) {
    // One model call that asked for two tool calls. Like the real agy, the
    // second call is only announced after the first one's result arrived,
    // and no model call (no usage) happens in between.
    for (const callId of ['call-1', 'call-2']) {
      const toolCall = {
        toolCallId: callId,
        name: `mcp_dsh-harness_${TOOL}`,
        args: TOOL_ARGS,
        status: 'pending',
        kind: 'execute',
        title: `MCP Tool ${TOOL}`,
      }
      update('tool_call', toolCall)
      await sleep(TICK_MS)
      if (!(await requestPermission(toolCall))) {
        reply(id, { stopReason: 'end_turn', usage: THOUGHT_USAGE })
        return
      }
      update('tool_call_update', { toolCallId: callId, status: 'in_progress' })
      const result = await mcpCall(TOOL, TOOL_ARGS)
      update('tool_call_update', {
        toolCallId: callId,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(result) } }],
      })
    }
    usageUpdate({ inputTokens: 300, cachedReadTokens: 100, outputTokens: 11 })
    message(`Done after running ${TOOL} twice.`, 'step-3')
    reply(id, { stopReason: 'end_turn', usage: { ...cumulative } })
    return
  }
  thought('Two steps of reasoning in one block.', 'step-1')
  await sleep(TICK_MS)
  message('The sky is blue. ', 'step-2')
  message('Because of scattering.', 'step-2')
  reply(id, { stopReason: 'end_turn', usage: THOUGHT_USAGE })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline !== -1) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    newline = buffer.indexOf('\n')
    if (line.length > 0) void handle(line)
  }
})

async function handle(line) {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = message
  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        sessionCapabilities: { resume: {}, load: {}, close: {}, list: {}, fork: {} },
      })
      return
    case 'session/new': {
      current = `fake-acp-${++conversations}`
      prompts = 0
      currentModel = 'gemini-4-neon'
      captureMcpServers(params?.mcpServers)
      record({
        method,
        cwd: params?.cwd,
        mcpServers: (params?.mcpServers ?? []).map((server) => server?.name),
        hasSocket: SOCKET !== undefined,
        hasToken: TOKEN !== undefined,
      })
      reply(id, sessionInfo(current))
      return
    }
    case 'session/resume': {
      current = typeof params?.sessionId === 'string' ? params.sessionId : `fake-acp-${++conversations}`
      prompts = 0
      captureMcpServers(params?.mcpServers)
      record({
        method,
        sessionId: params?.sessionId,
        cwd: params?.cwd,
        mcpServers: (params?.mcpServers ?? []).map((server) => server?.name),
        hasSocket: SOCKET !== undefined,
        hasToken: TOKEN !== undefined,
      })
      reply(id, sessionInfo(current))
      return
    }
    case 'session/set_model':
      if (typeof params?.modelId === 'string') {
        const base = params.modelId.replace(/-(low|medium|high|xhigh|max)$/, '')
        if (FAMILIES[base] !== undefined) currentModel = base
      }
      record({ method, modelId: params?.modelId })
      reply(id, {})
      return
    case 'session/set_config_option':
      record({ method, configId: params?.configId, value: params?.value })
      if (params?.configId === 'thought_level') {
        const offered = (FAMILIES[currentModel]?.levels ?? []).map((level) => level)
        if (!offered.includes(params?.value)) {
          send({
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: `Thinking level "${String(params?.value)}" is not offered for model "${FAMILIES[currentModel]?.name ?? currentModel}"`,
            },
          })
          return
        }
      }
      reply(id, {})
      return
    case 'session/cancel':
      record({ method })
      if (id !== undefined) reply(id, {})
      return
    case 'session/prompt':
      if (PROMPTS_OUT !== undefined) {
        mkdirSync(dirname(PROMPTS_OUT), { recursive: true })
        appendFileSync(PROMPTS_OUT, `${JSON.stringify({ prompt: params?.prompt })}\n`)
      }
      if (process.env.FAKE_ACP_CLOUD_PROBE === '1') {
        const probeOut = process.env.FAKE_ACP_CLOUD_PROBE_OUT
        const baseUrl = process.env.CLOUD_CODE_URL
        const record = { baseUrl, model: currentModel, prompt: params?.prompt }
        try {
          if (baseUrl === undefined || baseUrl.length === 0) throw new Error('CLOUD_CODE_URL is not set')
          const body = {
            request: {
              model: currentModel,
              contents: [{ role: 'user', parts: [{ text: JSON.stringify(params?.prompt ?? []) }] }],
            },
          }
          const response = await fetch(`${baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer fake' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(10_000),
          })
          record.status = response.status
          record.response = await response.text()
        } catch (error) {
          record.error = error?.message ?? String(error)
        }
        if (probeOut !== undefined) {
          mkdirSync(dirname(probeOut), { recursive: true })
          appendFileSync(probeOut, `${JSON.stringify(record)}\n`)
        }
      }
      if (FAIL_PROMPT > 0 && prompts + 1 === FAIL_PROMPT) {
        prompts += 1
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: `fake prompt failure at prompt ${FAIL_PROMPT}` } })
        return
      }
      await runPrompt(id)
      return
    default:
      break
  }
  if (id !== undefined && pendingPermissions.has(id)) {
    const resolve = pendingPermissions.get(id)
    pendingPermissions.delete(id)
    const outcome = message.result?.outcome
    resolve(outcome?.outcome === 'selected' && outcome?.optionId === 'allow')
    return
  }
  if (id !== undefined) reply(id, {})
}
