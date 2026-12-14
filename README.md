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
| `denyTools` | broad built-in list | Replaces the agy built-in deny list. |
| `settings` | permission baseline | Merged over the plugin's `--settings` document. |
| `extraArgs` | `[]` | Extra argv appended to every launch. |
| `cwd` | the harness's cwd | Working directory for agy. |
| `parkQuiesceMs` | 750 | Stream-silence window that marks a tool boundary. |
| `idleMinutes` / `parkedMinutes` | 5 / 30 | Idle process lifetimes. |
| `mcpConfigPath` | `~/.gemini/config/mcp_config.json` | Where the harness MCP entry is installed. |

## Testing

```sh
npm test    # offline: fake-agy integration + unit tests, no network, no tokens
npm run smoke   # live: real agy calls through your login (spends tokens)
```

The offline suite drives the full adapter against a fake `agy` that speaks
the stream-json protocol, including the park/resume loop, stale-resume
fallback, history edits, and MCP config install/restore.

## Attribution

Design and architecture ported from **dsh-claude-agent** by **clioo**
(Copyright (c) 2026 clioo, MIT). This port retargets that design from the
Claude Agent SDK to the Google Antigravity CLI stream-json protocol; the
`agy`-specific adapter, MCP bridge and protocol parser are new work
(Copyright (c) 2026 Mark Bakhit, MIT).
