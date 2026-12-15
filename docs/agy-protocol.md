# The `agy` wire protocol (as relied on by this plugin)

What this plugin assumes about the Google Antigravity CLI's headless
stream-json mode, what is verified offline, and what was confirmed against
the live CLI. Items marked **SPIKE** during the feasibility research were
probed against **agy 1.5.30** on 2026-12-14 and are recorded as
**CONFIRMED** below; the original assumption stays visible where the probe
changed it.

## Launch

```
agy --input-format stream-json --output-format stream-json \
    [--model <id>] [--conversation <conversation-id>] \
    --settings '<json>'
```

- Prompts are written to stdin as newline-delimited JSON messages.
- Everything the plugin decides about the agent is a launch setting; it never
  rewrites a request. There is no per-launch MCP config flag, so the harness
  MCP server is registered in the global `~/.gemini/config/mcp_config.json`
  while the plugin is loaded and removed on dispose.
- `--settings` carries the permission baseline: allow
  `mcp(dsh-harness/*)`, deny agy's sensitive built-in ACTIONS (see
  `ACTION_DENY` in `lib/adapter.js`). **CORRECTED 2026-12-14**: agy's
  permission grants are `action(target)` strings, not tool names — bare
  tool names like `run_command` are invalid grant strings that agy discards
  with `ignoring invalid grant string` warnings and that match nothing (the
  old tool-name deny list was a silent no-op). The action vocabulary is
  `read_file`, `write_file`, `read_url`, `execute_url`, `command`,
  `unsandboxed`, `mcp` (https://antigravity.google/docs/permissions/);
  `command(*)`, `read_file(*)`, `write_file(*)`, `read_url(*)` and
  `execute_url(*)` cover the sensitive built-ins, and agy enforces them
  internally: the tool call fails before the client permission gate and the
  model continues with the error. A rejection at the client gate would
  instead END the turn (verified against agy 1.5.30: the `reject` and
  `cancelled` outcomes both terminate the prompt after the reasoning
  streamed so far), so the ACP gate allows every request. `agy acp` has no
  inline `--settings` flag: the same document is written to
  `~/.gemini/antigravity-cli/<cliDirName>/settings.json` and the launch
  names it with `--cli_dir_name` (conversations stay in the shared
  app-data dir, so resume is unaffected).
- agy has no system-prompt flag and no hot model switch: the system text is
  prepended to the first user message, and a settings change restarts the
  process (resuming the conversation).

## Stream events

**CONFIRMED**: every stdout event is an envelope — the kind under `event`,
the payload nested under the same key, `conversation_id` mirrored at the top
level: `{"event":"step_update","step_update":{…},"conversation_id":"…"}`.
`lib/session.js` `normalizeEvent()` flattens these to the `{type: kind, …payload}`
shape the turn parser consumes.

- `init` — session start: `init: {model?, cwd, tools[~60], permission_mode}`.
  **CONFIRMED**: there is NO `mcp_servers` field (the tool surface arrives
  lazily through the MCP server, not as native declarations); the parser's
  mcp_servers check only fires for builds that do report it.
- `step_update` — model output as it streams: `agent_response` steps carry
  `text_delta` (**CONFIRMED**: reply text streams this way; `result.response`
  is the aggregate), `tool` steps carry `tool_name` + `tool_info`. The first
  `tool` event (state `ACTIVE`) announces a call; the second (state `DONE`)
  repeats the same `tool_info` plus `output` (or `error`). No reasoning-text
  deltas were observed from gemini-4-neon-high; reasoning reaches usage
  counters only (`usage.thinking_tokens`). `lib/turn.js` still accepts the
  documented reasoning variants.
- `result` — turn end: `{conversation_id, status, response, duration_seconds,
  num_turns, usage, denied_actions?}`. **CONFIRMED**: `usage` uses
  `input_tokens`, `output_tokens`, `thinking_tokens`, `cache_read_tokens`,
  `total_tokens` and is conversation-cumulative. `denied_actions` is an array
  of `{action, display_name}`; a turn whose only action was permission-denied
  (empty `response`) surfaces as a provider error instead of an empty success.

## MCP bridge

- Server name `dsh-harness` (`SERVER_NAME` in `lib/tools.js`).
- The config entry runs `lib/bridge.mjs` (stdio) with `timeoutSeconds: -1`
  so a harness tool that runs for minutes is not cut off.
- The bridge proxies `tools/list` and `tools/call` over a per-session Unix
  socket; its address comes from `DSH_ANTIGRAVITY_SOCKET` in the environment.
  **CONFIRMED**: agy forwards its whole environment to the MCP servers it
  spawns (verified with an env-dumping probe server).
- **CONFIRMED — the surface is LAZY**: agy does not register MCP tools
  natively. The model discovers them from schema files agy caches under
  `~/.gemini/antigravity-cli/mcp/<server>/<tool>.json`, then calls the
  built-in dispatcher `call_mcp_tool` with **capitalized** parameter keys:
  `{Arguments: {…}, ServerName: "dsh-harness", ToolName: "<tool>"}`. The
  allow rule `mcp(<server>/*)` covers dispatcher calls. `lib/tools.js`
  `harnessNameOf()` matches this spelling (plus camelCase variants, the eager
  `mcp_dsh-harness_<tool>` / `mcp__dsh-harness__<tool>` forms, and bare
  names) and refuses calls whose `ServerName` names another server.
- agy's MCP client handshake (observed): a non-standard `server/discover`
  notification-style request (error-tolerant), then `initialize` with
  `protocolVersion: 2025-11-25` and `clientInfo: antigravity-client`, then
  `tools/list` / `tools/call`. The SDK-based socket server handles all of it.

## Park / resume

agy has no pre-dispatch hook, so a tool boundary is detected by stream
quiescence (`QUIESCE_MS = 750`) and calls are matched to harness results by
name, first-in-first-out. A parked turn is resumed by relaunching agy with
`--conversation <id>`; a stale id is detected by the launch failing and is
retried as a fresh conversation replaying the whole history.
**CONFIRMED end-to-end by the live smoke test**: park on the dispatcher
announcement, resolve via the bridge, resume, and the `DONE` echo (which
carries `output`) is correctly skipped as an already-announced call.

## Known limitations (confirmed, cannot be gated)

- `read_file` is a hidden built-in: it is absent from the `init` tools list,
  yet it executes even when listed in the deny list (the deny entry is
  silently ignored — the tool is not permission-managed). The model uses it
  to read the MCP schema cache files; workspace isolation therefore cannot
  extend to it via `--settings`. The harness still owns every tool it offers.
- On teardown the plugin writes a best-effort `{event:"interrupt"}` to stdin;
  agy 1.5.30 logs `warning: ignoring unsupported stream input message event
  "interrupt"`. Expected and harmless — teardown relies on stdin close and
  signals, not on the interrupt.

## Formerly-open spike items — all resolved (agy 1.5.30, 2026-12-14)

1. ~~Environment forwarding~~ → **CONFIRMED** (see MCP bridge).
2. ~~Tool surface shape~~ → **CONFIRMED lazy**, dispatcher params capitalized
   (see MCP bridge).
3. ~~Built-in tool action names for the deny list~~ → **CORRECTED 2026-12-14**:
   deny entries must be `action(target)` grant strings (`command(*)`,
   `read_file(*)`, …), not the `init` event's tool ids; see `ACTION_DENY`.
4. ~~Reasoning stream format~~ → no reasoning-text deltas observed; usage
   carries `thinking_tokens`. Variant matchers kept.
## Agent Client Protocol surface (`agy acp`, verified 2026-12-14, agy 1.5.30)

The `acp` transport (`lib/acp.js`) drives `agy acp` over stdio JSON-RPC.
Verified facts:

- Handshake: `initialize` (protocolVersion 1) → `session/new` with
  `{cwd, mcpServers}` → `session/set_model {sessionId, modelId}` (base ids
  only; the option list carries no variant suffixes) →
  `session/set_config_option {sessionId, configId, value}`.
- **Gotcha:** `session/set_config_option` reads the option key as `configId`,
  not the ACP spec's `optionId`; sending `optionId` fails with
  `-32602 Unknown config option: ` (empty name).
- Config options published by `session/new`: `model` (select),
  `thought_level` (select, `low|medium|high|xhigh`, default `high`; no
  `none`/`max`), `mode` (select).
- One turn = `session/prompt {sessionId, prompt:[{type:text,text}]}`; the
  agent answers with `session/update` notifications whose
  `params.update.sessionUpdate` is `agent_thought_chunk` /
  `agent_message_chunk` (`content.text` + `messageId`), `tool_call` /
  `tool_call_update` (`toolCallId`, `name`, `args`, `status`), plus
  `usage_update`, `session_info_update`, `available_commands_update`,
  `config_option_update`, `current_mode_update`. The turn ends with the
  prompt response `{stopReason, usage{inputTokens, outputTokens,
  cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens}}`
  (cumulative over the conversation).
- Permission gate: the agent sends `session/request_permission` with
  `{sessionId, toolCall, options}`; answer
  `{result:{outcome:{outcome:'selected', optionId}}}`. Harness tools arrive
  as `call_mcp_tool` with capitalized `Arguments`/`ServerName`/`ToolName`.
  **The answer must always allow**: a `reject`/`cancelled` outcome ends the
  prompt after the reasoning streamed so far (verified 2026-12-14 — no
  non-fatal answer exists), so sensitive built-ins are denied internally by
  the launch settings file instead, and the gate allows + warns on unmapped
  names.
- **Thinking content is not emitted:** with `thought_level: xhigh` and
  `thoughtTokens > 0` in the usage, no `agent_thought_chunk` arrives on
  `gemini-4-neon`, `gemini-4-hydrogen` or `claude-opus-5-5`; saved
  transcripts contain no thought text either. The `stream-json` surface
  likewise carries only counters. Reasoning blocks therefore stay empty
  until a future agy build streams thought content; `lib/turn.js` maps the
  chunks the moment they arrive.
- No launch flags: `agy acp` rejects `--model`/`--effort` ("flags provided
  but not defined"); model and effort are protocol calls only.
