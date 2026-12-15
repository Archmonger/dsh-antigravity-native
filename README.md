# Antigravity Agent for DeepSeek Harness

An `antigravity-agent` model provider for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
that runs the user's installed **Google Antigravity CLI** (`agy`) through its
headless stream-json mode. Antigravity keeps its own authentication, its own
agent brain and its own request; the plugin adds the harness's UI, tools and
history around it.

> Not affiliated with, endorsed by, or sponsored by Google, DeepSeek, or the
> Antigravity project. "Antigravity" and "Gemini" are used descriptively.

## Design

This is a port of the design shipped by [dsh-claude-agent](https://github.com/clioo/dsh-claude-agent)
(by clioo) for Claude Code, retargeted to `agy`:

- **The plugin never becomes a third-party client for your credentials.** It
  runs the unmodified `agy` binary you installed and signed in with. Every
  model request is made by agy itself, so a Google account, an enterprise
  license or a proxy all keep working.
- **The harness owns tools, history, compaction and UI.** agy's built-in
  tools are denied at launch; the harness's tools are exposed to agy through
  a per-session MCP bridge (a Unix socket this process serves, proxied by a
  stdio bridge agy spawns).
- **Tool rounds survive.** A tool round is two harness calls but one agy
  turn, so the process is parked at the tool boundary (stream quiescence,
  first-in-first-out name matching) and resumed with the results via
  `--conversation <id>`.
- **History that resumes.** The harness history is the source of truth; only
  what agy has not seen is sent, and the conversation resumes across DSH
  restarts. A stale or failed resume falls back to replaying the whole
  history in a fresh conversation.

The wire protocol details this port relies on, including the items still
awaiting verification against a real CLI build, are documented in
[docs/agy-protocol.md](docs/agy-protocol.md).

## Features

- **Gemini models from your own login**: the model list agy reports,
  discovered at runtime and cached, plus any ids you pin in config.
- **Harness tools over MCP**: verbatim JSON Schemas, delivered through the
  per-session bridge; the parser accepts the known agy MCP tool-name shapes.
- **Correct usage reporting**: per-call token usage from the `result` event.
- **No credential handling**: authentication stays entirely inside agy.

## Requirements

- DeepSeek Harness 0.2.1 or later (the provider is a Host bundle).
- The **Google Antigravity CLI** (`agy`) installed and signed in once:

  ```sh
  agy   # first run: sign in with your Google account
  ```

## Install

```sh
dsh plugin add link:/path/to/dsh-antigravity-agent
```

Then pick an `antigravity-agent` model per agent, or set
`agent-default-model` to `{ provider: antigravity-agent, model: <id> }`.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `executable` | `agy` from `PATH` | The Antigravity CLI to run. |
| `models` | auto-discovered | Pins or extends the model list. |
| `maxOutputTokens` | unset | Caps the model's output. |
| `denyTools` | `[]` | Extra deny entries appended to the action baseline. Entries must be agy grant strings (`action(target)`, e.g. `command(git push)`); bare tool names are silently discarded by agy. |
| `settings` | permission baseline | Merged over the plugin's permissions document. |
| `cliDirName` | `dsh-antigravity-agent` | The agy cli subdirectory holding the plugin's permissions file. |
| `extraArgs` | `[]` | Extra argv appended to every launch. |
| `cwd` | the harness's cwd | Working directory for agy. |
| `parkQuiesceMs` | 750 | Stream-silence window that marks a tool boundary. |
| `transport` | `acp` | `acp` (Agent Client Protocol over `agy acp`) or `stream-json` (the older print-mode wire). |
| `autoCompactOverride` | `100%` | agy's auto-compaction threshold (`AGY_CLI_AUTO_COMPACT_OVERRIDE`): a token count, `K`/`M` shorthand, or a percentage of the model's context window. `100%` compacts only at the last possible moment — DSH's own session compression stays the primary mechanism. `""` or `off` restores agy's server default. |
| `idleMinutes` / `parkedMinutes` | 5 / 30 | Idle process lifetimes. |
| `mcpConfigPath` | `~/.gemini/config/mcp_config.json` | Where the harness MCP entry is installed. |

## Transport and thinking

The default transport is `acp`: the plugin runs `agy acp` and speaks the Agent
Client Protocol over the child's stdio (JSON-RPC: `initialize`, `session/new`
with the harness MCP bridge, `session/set_model`, `session/set_config_option`
for the thinking level, `session/prompt`, `session/request_permission`). The
older `stream-json` transport remains available with `transport: "stream-json"`.

### Tool policy

agy's permission grants are `action(target)` strings, not tool names — bare
names like `run_command` are invalid grant strings agy discards. The plugin
therefore denies agy's sensitive built-ins through the action vocabulary:
`command(*)`, `read_file(*)`, `write_file(*)`, `read_url(*)`, `execute_url(*)`
(a write implies the read; `edit_file` is covered by `write_file`), with the
harness MCP bridge allowed via `mcp(dsh-harness/*)`.

On the `acp` transport the policy is written to a permissions file in a
dedicated cli directory (`~/.gemini/antigravity-cli/<cliDirName>/settings.json`,
overridable with `cliDirName`, `ANTIGRAVITY_GEMINI_DIR` or `--gemini-dir`
extra args) and the launch names it with `--cli_dir_name`; `agy acp` has no
inline `--settings` flag. Conversations stay in the shared app-data directory,
so resume is unaffected. The `stream-json` transport passes the same document
inline as `--settings`.

These denials are enforced inside agy: the tool call fails before the client
permission gate and the model continues with the error. A rejection at the
client gate would instead end the turn after the reasoning streamed so far
(verified against agy 1.5.30), so the gate allows every request and warns on
unmapped names. As a safety net, a turn that ends at a clean stop without any
text or tool-call content — the agent stopping internally mid-thought — is
surfaced as an error instead of an empty "completed" turn.

Thinking rendering lives on the `acp` transport: the protocol defines
`agent_thought_chunk` notifications, and the plugin maps them onto DSH
reasoning blocks (`lib/acp.js` → `lib/turn.js`). As of agy 1.5.30 the CLI does
not emit thought **content** on any surface — `stream-json` carries only
`thinking_tokens` counters, the ACP server never sends `agent_thought_chunk`
(verified live on `gemini-4-neon`, `gemini-4-hydrogen` and `claude-opus-5-5`
at `thought_level: xhigh`), and saved transcripts hold no thought text — so
reasoning blocks stay empty until a future build starts streaming them. The
mapping is exercised offline by `test/acp-session.test.js` and
`scripts/fake-agy-acp.mjs`, and lights up automatically the moment the chunks
arrive.

Everything else was verified live against a real signed-in CLI: model and
thinking-level selection, the parked/resumed tool round through the MCP
bridge (including the lazy `call_mcp_tool` dispatcher's capitalized arguments)
and cumulative usage reporting.

## Testing

```sh
npm test    # offline: fake-agy integration + unit tests, no network, no tokens
npm run smoke   # live: real agy calls through your login (spends tokens)
```

The offline suite drives the full adapter against fake `agy` binaries that
speak both wire protocols (`scripts/fake-agy.mjs`, `scripts/fake-agy-acp.mjs`),
including the park/resume loop, stale-resume fallback, history edits, the
permission gate and MCP config install/restore.

## Attribution

Design and architecture ported from **dsh-claude-agent** by **clioo**
(Copyright (c) 2026 clioo, MIT). This port retargets that design from the
Claude Agent SDK to the Google Antigravity CLI stream-json protocol; the
`agy`-specific adapter, MCP bridge and protocol parser are new work
(Copyright (c) 2026 Mark Bakhit, MIT).
