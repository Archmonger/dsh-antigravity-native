# The `agy` wire protocol (as relied on by this plugin)

How this plugin uses the Google Antigravity CLI's headless modes: stream-json
and Agent Client Protocol (`agy acp`, the default). The sections below record
what is verified offline and what was confirmed against live CLI builds
(agy 1.5.30/1.5.31, 2026-12-14). Where a probe corrected an earlier
assumption, the current behavior is stated.

## Launch

```
agy --input-format stream-json --output-format stream-json \
    [--model <id>] [--conversation <conversation-id>] \
    --settings '<json>'
```

- Prompts are written to stdin as newline-delimited JSON messages.
- **Input is text-only (live-verified 2026-12-14, agy 1.5.31):** a user
  message whose content contains a non-text block fails with `stream input
  content block type "image" is not supported (only "text")`. The plugin
  therefore converts images to text placeholders and advertises text-only
  input on stream-json. ACP accepts image blocks as `{type: "image", data,
  mimeType}` (verified live with a valid PNG).
- There is no per-launch MCP config flag on stream-json, so the harness MCP
  server is registered in the Gemini directory's `config/mcp_config.json`
  (`~/.gemini` by default, overridable with `ANTIGRAVITY_GEMINI_DIR` or
  `--gemini-dir`/`--gemini_dir`) while the plugin is loaded and removed on
  dispose. The file is merged, preserves unrelated entries, and is left
  untouched and reported if malformed or unreadable.
- With `nativeTools: false` (the default), `--settings` carries the permission
  baseline: `agentMode: ""` (Default), allow `mcp(dsh-harness/*)` and
  `read_file(<appDataDir>/mcp)` for the lazy MCP schema cache, deny the
  workspace roots (runtime-context workspace or configured cwd, plus
  `--add-dir`), the sensitive built-ins (see `ACTION_DENY` in
  `lib/adapter.js`), and every existing sibling along the schema cache's
  ancestor chain (root dirs such as `/etc`, `/tmp`, `/usr`, non-workspace home
  dirs, the shared Gemini config dir, and agy's log/conversation/settings
  dirs). Deny precedence makes that sibling enumeration the way to confine
  `read_file` to the cache without denying the cache's own path chain.
  In the default mode, if a workspace root overlaps the schema cache, deny
  precedence would block the schema loader: stream-json refuses to launch that
  configuration, while ACP warns once and skips the overlapping root deny.
  With `nativeTools: true` (opt-in native agy tools), the sensitive-built-in,
  workspace and outside-read denials are omitted; only internal-path
  `read_file` denies plus `denyTools` remain.
  **CORRECTED 2026-12-14**: agy's
  permission grants are `action(target)` strings, not tool names — bare
  tool names like `run_command` are invalid grant strings that agy discards
  with `ignoring invalid grant string` warnings and that match nothing (the
  old tool-name deny list was a silent no-op). The action vocabulary is
  `read_file`, `write_file`, `read_url`, `execute_url`, `command`,
  `unsandboxed`, `mcp` (https://antigravity.google/docs/permissions/);
  `command(*)`, `write_file(*)`, `read_url(*)` and `execute_url(*)` cover the
  sensitive built-ins (workspace `read_file(<root>)` denials are added
  separately), and agy enforces them
  internally: the tool call fails before the client permission gate and the
  model continues with the error. A rejection at the client gate would
  instead END the turn (verified against agy 1.5.30: the `reject` and
  `cancelled` outcomes both terminate the prompt after the reasoning
  streamed so far), so the ACP gate ALWAYS selects an allow option: policy is
  enforced in agy's settings, not in the gate. A read that still reaches the
  gate (for example a file created after launch in a directory outside the
  generated deny list) is allowed rather than ending the turn. `agy acp` has no
  inline `--settings` flag: the same document is written to
  `~/.gemini/antigravity-cli/<cliDirName>/settings.json` and the launch
  names it with `--cli_dir_name` (conversations stay in the shared
  app-data dir, so resume is unaffected).
- agy has no system-prompt flag: the system text is prepended to the first
  user message of a fresh conversation (a changed system prompt therefore
  forces a fresh replay). On stream-json, model/effort and launch-setting
  changes relaunch the process and resume the conversation; ACP can switch
  model/effort in the live session.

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
- The socket is mode `0600` and requires `AUTH <token>` as its first line
  before any MCP traffic. The token is random per session. On ACP, socket and
  token are placed only in the harness server's `mcpServers[].env`; on
  stream-json they travel in agy's environment and are therefore forwarded to
  every MCP server agy spawns.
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

agy has no pre-dispatch hook, so a tool boundary is detected from a harness
tool announcement followed by stream quiescence (`parkQuiesceMs`, default
750 ms). A tool is never parked before it has been announced. Calls are
matched to harness results by name and arguments, with first-in-first-out
matching as a fallback for identical same-name calls. Announcements are not
de-duplicated by name or arguments: every active agy announcement becomes a
separate harness call, and only completion echoes carrying output/error are
ignored.
On stream-json the parked turn is resumed by relaunching agy with
`--conversation <id>`; a stale id is detected by the launch failing and is
retried as a fresh conversation replaying the whole history. On ACP the
parked process itself is resumed in place, and a recorded conversation is
resumed with `session/resume`.
**CONFIRMED end-to-end by the live smoke test**: park on the dispatcher
announcement, resolve via the bridge, resume, and the `DONE` echo (which
carries `output`) is correctly skipped as an already-announced call.

## Large replay chunking (corrected live on agy 1.5.31)

- **Per-step limit:** agy truncates a single user input step above 131,072
  tokens. Verified live on `gemini-4-neon` with random base64 prompts: 120k
  bytes (~91.6k tokens), 150k bytes (~112.7k tokens) and 180k bytes (~132.9k
  tokens including cache) all reached the model, while 200k bytes (~150k
  tokens) and 260k bytes were cut, and the trailing instruction was lost. The
  truncation keeps the head and drops the tail (verified with position markers;
  the model reported `<truncated ... bytes>`). The effective total includes
  agy's system/tool prefix (~9.7k tokens). Multi-turn context is not capped at
  this limit: a 77.9k-token first prompt followed by a second prompt whose
  reported input+cache was 146k tokens succeeded.
- **Impact:** a fresh replay sent as one `<conversation-checkpoint>` message
  drops the end of the history and the trailing current user request whenever
  it exceeds the ceiling. The plugin therefore splits fresh replays and
  oversized single requests into chunks of at most 110,000 UTF-8 bytes
  (`REPLAY_CHUNK_BYTES`; byte-level tokenization is at most one token per
  byte, leaving room for wrappers and the system prefix).
- **Wire sequence:** each context chunk is a separate `session/prompt` /
  stream-json user turn wrapped in `<conversation-context part="i/n">…` and
  ends with "Reply with exactly: ACK". Oversized current-request chunks use
  `<user-message-part part="i/n">…`, and the final prompt carries the actual
  request (with a short `<user-message-part-note>` when it was split).
  Intermediate replies are discarded; harness MCP calls are answered with an
  immediate tool error during replay (`PendingTools.rejecting`) so nothing
  parks without a harness turn. The final prompt's usage is reported normally.
- **Trade-off:** each replay chunk is one extra model turn on entry to a fresh
  conversation (tokens spent, small `ACK` replies). Verified live through the
  real adapter: a ~40k-word/4-chunk old history plus current question
  completed with `FINISH stop` and the model answered the two history markers.
  Resumed turns and small fresh turns stay single-prompt.

## Permission model (corrected live on agy 1.5.31)

- `read_file` is absent from the `init` tools list but IS permission-managed.
  Earlier testing concluded it ignored deny entries; live probes on 1.5.31
  show `read_file(<workspace>)` produces "Permission denied ... Matches
  user-configured deny rule", while `read_file(<appDataDir>/mcp)` succeeds.
  The earlier conclusion was a false negative caused by agy defaulting
  headless runs to Auto, where outside-workspace reads are auto-allowed.
- In the default mode (`nativeTools: false`), both transports therefore write
  `agentMode: ""` (Default): stream-json headless Ask is auto-denied, while
  ACP's client gate always allows whatever reaches it, so the settings deny
  rules are the enforcement point. The settings allow harness MCP tools plus
  the lazy MCP schema cache directory (`<appDataDir>/mcp`), deny
  `command(*)`/`write_file(*)`/`read_url(*)`/`execute_url(*)`, the workspace
  roots (the DSH runtime-context workspace or configured cwd, plus `--add-dir`),
  and existing siblings along the schema cache's ancestor chain (root dirs
  such as `/etc`, `/tmp`, `/usr`, non-workspace home dirs, the Gemini config
  dir, and agy's log/conversation/settings dirs). With `nativeTools: true`,
  only internal-path `read_file` denies plus `denyTools` are written.
- On ACP the permission gate ALWAYS selects an allow option. A reject, cancel,
  JSON-RPC error, or other non-allow answer ends the turn after the reasoning
  streamed so far, with no reply (verified live 2026-12-14: Neon's first
  `read_file` on the workspace reached the gate and returned `approved=false`,
  killing the turn). The sensitive actions and workspace reads are therefore
  denied internally by agy's settings, where the model gets an ordinary tool
  error and continues. A read that reaches the gate is allowed rather than
  killing the turn.
- In the default mode the harness still owns every tool it offers; workspace
  reads that are denied in settings do not execute, and the model receives the
  denial and can use the harness tool instead. With `nativeTools: true`,
  overlapping DSH core tools are withheld from the MCP bridge by default
  (`bridgeTools: 'plugins'`) while non-overlapping plugin and harness-control
  tools stay bridged; `bridgeTools`, `coreTools` and `bridgeToolNames` control
  that surface.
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
   `write_file(*)`, `read_file(<root>)`, …), not the `init` event's tool ids;
   see `ACTION_DENY` and `#denyTools`.
4. ~~Reasoning stream format~~ → no reasoning-text deltas observed; usage
   carries `thinking_tokens`. Variant matchers kept.

## Agent Client Protocol surface (`agy acp`, verified 2026-12-14, agy 1.5.30)

The `acp` transport (`lib/acp.js`) drives `agy acp` over stdio JSON-RPC.
Verified facts:

- Handshake: `initialize` (protocolVersion 1, `clientInfo` name `t3-code`,
  title `T3 Code`, this plugin's package version, matching T3 Code's ACP
  client identity) → `session/new` with
  `{cwd, mcpServers}` (or `session/resume {sessionId, cwd, mcpServers}` for a
  recorded conversation) → `session/set_model {sessionId, modelId}` →
  `session/set_config_option {sessionId, configId, value}` when the model has
  no variant id.
- **Model ids (live 1.5.31):** `session/new`/`session/resume` publish
  `models.availableModels` as variant ids (for example
  `gemini-4-neon-high`, `gemini-4-carbon-high`) and `configOptions` with a
  model select plus a per-model `thought_level` list. `session/set_model`
  accepts either a base id or a variant id. The plugin sends the matching
  variant id when that family publishes variants, clamps the requested level
  to the offered levels (Carbon has no `xhigh`; `max` folds to `xhigh`,
  `none` to `low`), and otherwise sends the base id plus a validated
  `session/set_config_option {configId: 'thought_level', value}`. Explicit
  variant model ids are sent as-is without a contradicting effort option.
  Model/effort changes switch in the live ACP session.
- **Capabilities and resume:** `agy acp` advertises `loadSession: true` and
  `sessionCapabilities` for `resume`/`load`/`fork`/`close`/`list`; the plugin
  uses `session/resume` and falls back to a fresh `session/new` replay when a
  recorded session cannot be resumed.
- **Gotcha:** `session/set_config_option` reads the option key as `configId`,
  not the ACP spec's `optionId`; sending `optionId` fails with
  `-32602 Unknown config option: ` (empty name).
- Config options published by `session/new`: `model` (select),
  `thought_level` (select, `low|medium|high|xhigh` on Neon; per-model
  offerings, Carbon lacks `xhigh`; default `high`; no `none`/`max`), `mode`
  (select).
- **Modes:** `session/new` publishes `default`, `accept-edits`, `auto` and
  `plan`. The plugin records the published modes but does not expose a mode
  selector to DSH and never switches modes; sessions stay on agy's default
  mode.
- One turn = `session/prompt {sessionId, prompt:[{type:text,text}]}`; the
  agent answers with `session/update` notifications whose
  `params.update.sessionUpdate` is `agent_thought_chunk` /
  `agent_message_chunk` (`content.text` + `messageId`), `tool_call` /
  `tool_call_update` (`toolCallId`, `name`, `args`, `status`), plus
  `usage_update`, `session_info_update`, `available_commands_update`,
  `config_option_update`, `current_mode_update`. The turn ends with the
  prompt response `{stopReason, usage{inputTokens, outputTokens,
  cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens}}`
  (cumulative over the internal calls of that one prompt).
- **ACP usage semantics (verified live 2026-12-14)**: every
  `usage_update` carries `used` (the current LLM call's prompt+output total)
  and `_meta.antigravity.turnUsage` (running totals that agy resets at the
  start of every `session/prompt` and accumulates after each internal call).
  The delta between two `turnUsage` reports is the current call's disjoint
  input/cache/output/reasoning usage. The terminal prompt response repeats
  the last running total. The plugin reports that latest call to DSH — not
  the running total and not the sum of calls in the prompt — so the harness
  meter tracks the real context size. The old "cumulative over the
  conversation" reading made the meter show a few thousand tokens on the
  first call of every new prompt, or an inflated sum when one prompt ran
  several tool calls.
- Permission gate: the agent sends `session/request_permission` with
  `{sessionId, toolCall, options}`; answer
  `{result:{outcome:{outcome:'selected', optionId}}}`. Harness tools arrive
  as `call_mcp_tool` with capitalized `Arguments`/`ServerName`/`ToolName`.
  The gate ALWAYS selects an allow option: a `reject`/`cancelled` outcome or a
  JSON-RPC error ends the prompt after the reasoning streamed so far
  (verified 2026-12-14 — no non-fatal answer exists). Policy lives in the
  launch settings file, where agy turns a denied built-in into a tool error
  the model sees and recovers from; sensitive built-ins and workspace reads
  are denied there before they reach the gate.
- **Images and MCP env:** `session/prompt` image content is
  `{type: 'image', data, mimeType}` (base64 data), unlike the Anthropic
  `{source: {...}}` shape. `session/new`'s `mcpServers` accepts the bridge's
  environment as a JSON object (`{DSH_ANTIGRAVITY_SOCKET: ...,
  DSH_ANTIGRAVITY_TOKEN: ...}`), and the bridge command falls back to
  Electron's `process.execPath` with
  `ELECTRON_RUN_AS_NODE=1` when no `node` is on PATH.
- **Settings file path:** `agy acp` reads `<geminiDir>/<appDataDir>/
  <cliDirName>/settings.json`, defaulting to
  `~/.gemini/antigravity-cli/<cliDirName>/settings.json` (app-data dir may
  be absolute; `--gemini_dir`, `--app_data_dir` and the matching env vars are
  accepted). The plugin writes this file on every ACP start, including
  ephemeral calls.
- **Thinking content is not emitted:** with `thought_level: xhigh` and
  `thoughtTokens > 0` in the usage, no `agent_thought_chunk` arrives on
  `gemini-4-neon`, `gemini-4-hydrogen` or `claude-opus-5-5`; saved
  transcripts contain no thought text either. The `stream-json` surface
  likewise carries only counters. Reasoning blocks therefore stay empty
  until a future agy build streams thought content; `lib/turn.js` maps the
  chunks the moment they arrive.
- No launch flags: `agy acp` rejects `--model`/`--effort` ("flags provided
  but not defined"); model and effort are protocol calls only.
