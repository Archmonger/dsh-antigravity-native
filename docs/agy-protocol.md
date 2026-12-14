# The `agy` wire protocol (as relied on by this plugin)

What this plugin assumes about the Google Antigravity CLI's headless
stream-json mode, what is verified offline, and what needs the live spike.
All flag and event details below come from the Antigravity CLI documentation
surveyed during the feasibility research; items marked **SPIKE** must be
confirmed against the installed CLI before the plugin is called production-
ready.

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
  `mcp(dsh-harness/*)`, deny the Antigravity built-in tool names (see
  `DEFAULT_DENY` in `lib/adapter.js`; the exact action names a given build
  uses are a **SPIKE** item — unknown deny names match nothing and are
  harmless).
- agy has no system-prompt flag and no hot model switch: the system text is
  prepended to the first user message, and a settings change restarts the
  process (resuming the conversation).

## Stream events

`lib/session.js` parses three event kinds:

- `init` — session start; reports the MCP servers agy connected to (and
  their tool counts). Surfaced through the plugin logger.
- `step_update` — model output as it streams: reasoning/text deltas and tool
  calls. The exact reasoning field shape is a **SPIKE** item; `lib/turn.js`
  accepts the documented variants.
- `result` — turn end: usage counters, the conversation id, and whether the
  turn ended on a tool call (park) or a reply.

## MCP bridge

- Server name `dsh-harness` (`SERVER_NAME` in `lib/tools.js`).
- The config entry runs `lib/bridge.mjs` (stdio) with `timeoutSeconds: -1`
  so a harness tool that runs for minutes is not cut off.
- The bridge proxies `tools/list` and `tools/call` over a per-session Unix
  socket; its address comes from `DSH_ANTIGRAVITY_SOCKET` in the environment
  agy forwards to the servers it spawns (**SPIKE**: forwarding is assumed,
  not yet verified against a real build).
- agy exposes MCP tools under a name the parser must accept: `lib/turn.js`
  and `lib/tools.js` match `mcp__dsh-harness__<tool>`, `mcp_dsh_harness_<tool>`
  and bare `<tool>` (**SPIKE**: the exact surface is build-dependent; the
  matcher accepts all known shapes).

## Park / resume

agy has no pre-dispatch hook, so a tool boundary is detected by stream
quiescence (`QUIESCE_MS = 750`) and calls are matched to harness results by
name, first-in-first-out. A parked turn is resumed by relaunching agy with
`--conversation <id>`; a stale id is detected by the launch failing and is
retried as a fresh conversation replaying the whole history.

## SPIKE items (need the installed CLI)

1. Environment forwarding: does agy pass `DSH_ANTIGRAVITY_SOCKET` to the MCP
   servers it spawns? If not, the bridge needs an alternative address
   channel.
2. Tool surface shape: eager vs lazy listing, and the exact MCP tool name
   transform.
3. Built-in tool action names for the deny list.
4. Reasoning stream format (field names inside `step_update`).
