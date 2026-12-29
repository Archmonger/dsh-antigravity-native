# Antigravity Native for DeepSeek Harness

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An `antigravity-native` model provider for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
that runs the user's installed **Google Antigravity CLI** (`agy`) through its
headless ACP or stream-json mode. Antigravity keeps its own authentication,
its own agent brain and its own request; the plugin adds the harness's UI,
tools and history around it.

> Not affiliated with, endorsed by, or sponsored by Google, DeepSeek, or the
> Antigravity project. "Antigravity" and "Gemini" are used descriptively.
>
> **Status:** 0.3.2. The provider has offline integration tests and live checks
> against `agy` 1.5.30/1.5.31 and 1.6.3. The CLI protocols are undocumented and may change
> between agy releases.

> This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

## Design

This is a port of the design shipped by [dsh-claude-agent](https://github.com/clioo/dsh-claude-agent)
(by clioo) for Claude Code, retargeted to `agy`:

- **The plugin never becomes a third-party client for your credentials and
  never proxies the agy↔Google connection.** It runs the unmodified `agy`
  binary you installed and signed in with. The final network request to Google
  is made by agy itself, so a Google account, an enterprise license or a proxy
  all keep working. To make host middleware work, the registered provider exposes the
  DSH request as standard OpenAI Chat Completions on a loopback server and
  sends it through the host's `fetch` inside the current model-call context.
  Host-level fetch/LLM middleware (compaction, routing, logging, etc.) can
  inspect and rewrite the request; the loopback server then feeds the
  (possibly rewritten) result to agy and converts its stream back into
  Chat Completions. This keeps third-party context managers and compression
  plugins working without provider-specific integration.
- **The harness owns tools, history, compaction and UI by default.** agy's
  built-in tools are denied at launch; the harness's tools are exposed to agy
  through a per-session MCP bridge (an owner-only Unix socket this process
  serves, authenticated with a per-session token, proxied by a stdio bridge
  agy spawns). Set `nativeTools: true` to let agy use its own built-ins
  instead (see [Tool policy](#tool-policy)).
- **Tool rounds survive.** A tool round is two harness calls but one agy
  turn, so the process is parked when a harness-mapped tool announcement is
  followed by a quiescent stream, then resumed in place with the results.
  Concurrent MCP requests are matched to announcements by name and arguments,
  with first-in-first-out matching as the fallback for identical calls.
- **History that resumes and survives rewrites.** The harness history is the
  source of truth; only what agy has not seen is sent, and the conversation
  resumes across DSH restarts. The fingerprint covers the entire current
  model-visible surface (including compaction checkpoints, pruned tool
  results, edited turns, and injected context), so any compaction or edit
  that changes an earlier message retires the agy conversation and replays
  the current surface instead of leaving agy with stale history. Both
  transports resume (ACP via `session/resume`, stream-json via
  `--conversation`); a stale or failed resume falls back to replaying the
  whole history in a fresh conversation. A changed system prompt always
  forces a fresh replay. When a fresh replay (or a single oversized current
  request) is larger than agy's per-user-step ceiling, ACP seeds agy's
  conversation trajectory database directly and resumes it, so the full
  history arrives without model acknowledgement calls. If that database is
  unavailable (or on stream-json), the fallback sends small acknowledged
  context parts followed by the real request as the final prompt, so the
  history and the current request are not tail-truncated.

The `agy` protocol details this port relies on, including what was verified
against live CLI builds, are documented in
[docs/agy-protocol.md](docs/agy-protocol.md).

## Features

- **Gemini models from your own login**: the model list agy reports,
  discovered at runtime and cached, plus any ids you pin or extend in config.
- **Family-default context windows before the first turn**: model families
  advertise defaults (Gemini 1,048,576 tokens, Claude 1,000,000 tokens)
  instead of a 200k placeholder. Live `usage_update` sizes (agy's raw model
  window) replace the defaults as they arrive, so DSH sees each model's true
  window. `maxContextWindow` can optionally cap it.
- **agy's own compaction is pushed to the full window**: agy treats
  `AGY_CLI_AUTO_COMPACT_OVERRIDE` as the conversation's context token budget
  and checkpoints or drops history beyond it. Its server default is far below
  the window (512,000 tokens in agy's checkpointer config). agy has no way to
  turn this off, so the plugin sets the largest value agy accepts, `100%`. agy
  then never compacts below the model's real window, and DSH's own
  compaction stays the only mechanism in practice.
- **Harness tools over MCP**: verbatim JSON Schemas, delivered through the
  per-session bridge; the parser accepts the known agy MCP tool-name shapes.
  Parallel and repeated tool announcements are preserved as separate calls,
  never collapsed by name or arguments.
- **Correct context usage reporting**: reports the latest Antigravity model
  call's disjoint input/output/cache counters. ACP's per-prompt cumulative
  `turnUsage` and stream-json's conversation-cumulative totals are both
  reduced to the current call, so the harness meter tracks the real context
  size instead of sums or stale deltas. agy runs the tool calls of one model
  response one at a time, so each parallel call after the first becomes a DSH
  step with no model call and no usage. On the wire path those steps send a
  flagged context estimate: the last call's context plus the results
  delivered since. Usage-driven middleware such as billion-context reads it
  instead of falling back to a raw history estimate, which could read several
  times the real context and trigger emergency compaction or truncation that
  forces agy to rebuild its cache. The plugin's own decoder drops the estimate,
  so DSH's token totals only count real calls.
- **Tool results stay visible to the model**: agy shows at most about 10 KiB
  of one MCP tool result inline. Larger text is replaced wholesale by a
  spill-file pointer, and larger images are dropped without the model seeing
  them. Results are therefore fitted to the cap. The head of long text and
  small images stay inline. The rest is saved in the conversation's
  `brain/<id>/dsh-tool-output/` directory (the only place agy's `read_file`
  may open), with a note pointing the model at it. Files are pruned after 24
  hours.
- **Compaction nudges stay visible too**: context that DSH or middleware adds
  during a tool loop (steering, reminders, billion-context nudges) rides on the
  last tool result, with room reserved for it. If the newest message is too
  long, its start and end stay inline and the full text is saved to a file.
- **Oversized image requests offload older images**: the provider measures the
  wire JSON body without materializing it. When it would exceed V8's string
  limit, it asks the host to offload the oldest eligible images and retries;
  omitted images appear as placeholder text in wire, history, and tool results
  instead of failing the turn with `Invalid string length`.
- **Large replays are not truncated**: agy caps one user input step at
  192,000 UTF-8 bytes (approximately 131,072 tokens) and silently drops the
  tail, which loses both history and the trailing current request. On ACP a
  large fresh context is seeded into agy's SQLite trajectory in ≤160,000-byte
  alternating user/planner steps and resumed, avoiding extra model calls.
  Where trajectory seeding is unavailable, or when the current request itself
  is oversized, ≤110,000-byte parts are sent as acknowledged context turns;
  the actual request is always the final prompt.
- **No credential handling**: authentication stays entirely inside agy.

## Requirements

- DeepSeek Harness 0.2.1 or later (the provider is a Host bundle).
- The **Google Antigravity CLI** (`agy`) installed and signed in once:

  ```sh
  agy   # first run: sign in with your Google account
  ```

## Install

From the plugin manager inside DSH: install bundle → specify this repo
(`github:Archmonger/dsh-antigravity-native` or a local clone path). Or install
the published package from npm with the CLI, replacing `desktop` with your
profile:

```sh
dsh plugin --profile web add @archiethemonger/dsh-antigravity-native
```

Restart the harness after installing or updating a plugin.

For local development, clone and link the checkout:

```sh
git clone https://github.com/Archmonger/dsh-antigravity-native.git
cd dsh-antigravity-native
npm install
dsh plugin add link:/path/to/dsh-antigravity-native
```

Then pick an `antigravity-native` model per agent, or set
`agent-default-model` to `{ provider: antigravity-native, model: <id> }`.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `executable` | `agy` from `PATH` | The Antigravity CLI to run. |
| `models` | auto-discovered | Pins entries and extends the discovered model list. An entry's `contextWindow` pins its capacity; otherwise family defaults apply and live reports refine them. |
| `maxContextWindow` | `0` (no cap) | Optional upper bound on the context window advertised to DSH (and therefore on when DSH compacts). `0` advertises each model's true window as agy reports it. |
| `keepAuthEnv` | `false` | Inherit ambient `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `AGY_ADC_AUTH` and `DSH_AGY_LOCAL_KEY` variables into agy. Off by default so a stray shell key cannot override the account you signed in with. |
| `denyTools` | `[]` | Extra deny entries appended to the generated permission baseline. Entries must be agy grant strings (`action(target)`, e.g. `command(git push)`); bare tool names are silently discarded by agy. |
| `nativeTools` | `false` | When `true`, let agy use its own built-in tools (shell, file I/O, search) instead of DSH tools. Omit the action baseline and workspace/outside `read_file` denials, keeping only internal agy path denies, and default `bridgeTools` to `'plugins'`. |
| `bridgeTools` | `true` when `nativeTools: false`; `'plugins'` when `nativeTools: true` | Which DSH tools are exposed over the MCP bridge: `true`/`'all'` bridges every schema, `'plugins'` withholds the overlapping DSH core tools unless `bridgeToolNames` re-enables them, and `false` bridges none. |
| `coreTools` | `bash`, `read`, `write`, `edit`, `glob`, `grep`, `read_image`, `working_directory` | Replaces the overlapping-tool list that `bridgeTools: 'plugins'` suppresses. |
| `bridgeToolNames` | `[]` | Extra tool names that stay bridged even when they appear in the suppressed set (exceptions for `bridgeTools: 'plugins'`). |
| `settings` | permission baseline | Merged over the plugin's permissions document. |
| `cliDirName` | `dsh-antigravity-native` | The agy cli subdirectory holding the plugin's permissions file. |
| `extraArgs` | `[]` | Extra argv appended to every launch. |
| `cwd` | the harness workspace | Working directory for agy. By default the plugin reads DSH's runtime-context `Current working directory` snapshot (falling back to the plugin process cwd); set this to override it. |
| `parkQuiesceMs` | 750 | Stream-silence window that marks a tool boundary. |
| `transport` | `acp` | `acp` (Agent Client Protocol over `agy acp`) or `stream-json` (the older print-mode wire). |
| `autoCompactOverride` | `100%` | agy's context token budget (`AGY_CLI_AUTO_COMPACT_OVERRIDE`): a token count, `K`/`M` shorthand, or a percentage of the model's context window (agy clamps to the window). agy checkpoints or drops history beyond it, and fails a turn whose newest input alone exceeds it. `100%` is the largest budget agy allows, so agy never compacts below the true window and DSH's own compaction stays the only mechanism in practice. `""` or `off` restores agy's much lower server default. |
| `idleMinutes` / `parkedMinutes` | 5 / 30 | Idle process lifetimes. |
| `mcpConfigPath` | `$ANTIGRAVITY_GEMINI_DIR/config/mcp_config.json` or `~/.gemini/config/mcp_config.json` | Where the harness MCP entry is installed for `stream-json`. ACP registers the bridge per session. |

## Transport and thinking

The default transport is `acp`: the plugin runs `agy acp` and speaks the Agent
Client Protocol over the child's stdio (JSON-RPC: `initialize`,
`session/new` or `session/resume` with the harness MCP bridge,
`session/set_model`, `session/set_config_option` for the thinking level when
the model has no variant id, `session/prompt`, `session/request_permission`).
Model and effort changes switch in the live session, and ACP asks the agent
for variant, base and image payloads using the shapes the protocol expects.
ACP is preferred over `stream-json` because it supports session resume,
image input, validated per-model effort selection and in-session model/effort
switching. ACP also publishes agy modes (`default`, `accept-edits`, `auto`,
`plan`), but DSH's provider interface has no mode selector, so sessions stay
on agy's default mode.
The older `stream-json` transport remains available with
`transport: "stream-json"`; its model and effort changes relaunch the process
and resume the conversation. Its input parser accepts only text content
blocks (live-verified: an `image` block fails with `stream input content block
type "image" is not supported (only "text")`), so on that transport images
become text placeholders and the provider advertises text-only input; ACP
accepts image blocks in its `{type, data, mimeType}` shape.

### Tool policy

By default (`nativeTools: false`) the harness owns the tool surface. agy's
permission grants are `action(target)` strings, not tool names — bare names
like `run_command` are invalid grant strings agy discards. The plugin
therefore denies agy's sensitive built-ins through the action vocabulary:
`command(*)`, `write_file(*)`, `read_url(*)`, `execute_url(*)` (`edit_file` is
covered by `write_file`), with the harness MCP bridge allowed via
`mcp(dsh-harness/*)`. Both transports force `agentMode: ""` (Default): recent
agy builds default headless runs to Auto, which auto-allows file reads outside
the workspace.

Set `nativeTools: true` to opt into agy's own built-in tools (shell, file I/O,
search, image reading) instead. That mode omits the action baseline and the
workspace/outside `read_file` denials, keeping only `read_file` denials for
agy's internal log, conversation, cli-dir and shared config directories. It
also defaults `bridgeTools` to `'plugins'`, which withholds the overlapping DSH
core tools (`bash`, `read`, `write`, `edit`, `glob`, `grep`, `read_image`,
`working_directory`) from the MCP bridge while keeping plugin tools and DSH
control surfaces (`subagent`, `*_goal`, `ask_user_question`, `schedule_*`,
`skill`, `present`) bridged. Set `bridgeTools: true` or `'all'` to bridge every
harness tool, `bridgeTools: false` to bridge none, `coreTools` to replace the
suppressed list, and `bridgeToolNames` to re-enable specific overlapping
tools. `denyTools` is appended to whichever baseline the selected mode
generates.

The launch cwd comes from DSH's runtime-context snapshot
(`working-directory:current`); `cwd` in the config overrides it. In the default
mode, the workspace root (and every `--add-dir` root) is denied explicitly with
`read_file(<root>)`, because agy auto-allows workspace reads in Default mode
while reads outside it go to Ask. The single allow exception is agy's lazy MCP
schema cache under `<appDataDir>/mcp`: that directory is allowed with
`read_file(<dir>)` so the hidden built-in can load harness tool schemas.
Because deny rules win over allow rules, the plugin also denies every existing
sibling along the schema cache's ancestor chain (root directories such as
`/etc`, `/tmp` and `/usr`, non-workspace home directories, the shared Gemini
config dir, and agy's log/conversation/settings dirs) plus the workspace roots.
That confines built-in reads to the schema cache without denying its path
chain. `read_file` is permission-managed (verified live on agy 1.5.31 — the old
"hidden tool ignores deny" observation was wrong).
If the workspace and the schema cache overlap, the `stream-json` transport
refuses to launch (deny precedence would make the schema loader unusable);
on ACP the plugin logs a warning and skips the overlapping root deny.
With `nativeTools: true`, none of the workspace or outside-read denials are
generated; agy's Default mode auto-allows workspace reads and sends outside
reads to Ask.

On the `acp` transport the policy is written to a permissions file in a
dedicated cli directory (`<geminiDir>/<appDataDir>/<cliDirName>/settings.json`,
default `~/.gemini/antigravity-cli/<cliDirName>/settings.json`) and the
launch names it with `--cli_dir_name`; `agy acp` has no inline `--settings`
flag. The accepted overrides are `cliDirName`, `ANTIGRAVITY_GEMINI_DIR` or
`--gemini-dir`/`--gemini_dir`, and `ANTIGRAVITY_APP_DATA_DIR` or
`--app-data-dir`/`--app_data_dir` (an absolute app-data dir is used as-is).
The settings file is also written for ephemeral ACP calls (titles, summaries).
Conversations stay in the shared app-data directory, so resume is unaffected.
The `stream-json` transport passes the same document inline as `--settings`
and installs the bridge entry only in the Gemini directory agy actually reads
(honoring the same path overrides); the entry is merged, never snapshotted
over, and removed on dispose only when this plugin still owns it.

The bridge socket is created with mode `0600` and its first line must be
`AUTH <per-session token>` before any MCP traffic is accepted. On ACP the
socket path and token travel only in the harness MCP server's own `env`, so
other MCP servers agy starts never see them. On `stream-json` they travel in
agy's environment, which agy forwards to every MCP server it spawns; use ACP
when other MCP servers are configured if that residual exposure matters.

In the default mode, these denials are enforced inside agy: the tool call fails
before the client permission gate and the model continues with the error. On
`stream-json`, paths that are not explicitly allowed fall to agy's Ask, which
headless auto-denies. On ACP the client gate ALWAYS selects an allow option: a
reject or error response at that gate ends the turn immediately after the
reasoning streamed so far, with no reply. Policy therefore lives entirely in
the settings file, where agy turns a denied built-in into an ordinary tool
error the model can recover from. A read that still reaches the gate (for
example a file created after launch in a directory outside the generated deny
list) is allowed rather than killing the turn. As a safety net, a turn that
ends at a clean stop without any text or tool-call content — the agent
stopping internally mid-thought — is surfaced as an error instead of an empty
"completed" turn.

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
thinking-level selection (including variant ids and per-model clamping),
ACP `session/resume`, the parked/resumed tool round through the MCP bridge
(including the lazy `call_mcp_tool` dispatcher's capitalized arguments) and
usage reporting.

### Session safety and compaction

`agy` occasionally reports its own runtime failures (quota exhaustion, auth
expiry, upstream API errors) as ordinary assistant messages beginning with a
standalone bare `⚠ ` marker. Both transports hold a message that starts with
that marker until it is complete, then classify it through the harness error
vocabulary (`QUOTA`, `AUTH`, `RATE_LIMIT`, `MAX_TOKENS`, or `PROVIDER_ERROR`)
instead of treating it as the model's answer; ACP cancels the turn and keeps
the process available for a later turn. The transient "stream was
interrupted" notice is dropped, and model prose that merely contains the
emoji form `⚠️` remains ordinary chat.

Compaction and other purpose-tagged calls (titles, summaries) always run in
their own ephemeral process and never enter a warm conversation. A compaction
request is built from the region being summarized, not the full live
conversation, and a failed or aborted compaction must not leave the live agy
conversation ahead of the DSH surface. Side calls do not modify the persisted
conversation record. A changed tool surface retires the live process and
resumes the recorded agy conversation so the MCP catalog is registered fresh.
The same isolation applies behind the OpenAI wire: middleware-rewritten
history is fed to the core as the current request, and wire-mode fingerprints
ignore representational message tags added by middleware while still passing
them through to the model. Trailing middleware-injected user messages and
content appended after a DSH message's source marker (for example a periodic
compaction nudge) are forwarded to agy, but are excluded from the durable
session record so they stay in the warm agy chat history without forcing a
replay on the next DSH turn.
Trailing harness-injected user-role context (runtime context, skill catalogs,
notices, reminders) is kept in the history side rather than mistaken for the
human's current request; developer tool-registry additions/removals are
rendered and fingerprinted so tool-surface changes reach agy. The vendor
persona line is removed from system prompts so the digest stays stable across
model switches.

## Testing

```sh
npm test    # offline: fake-agy integration + unit tests, no network, no tokens
npm run smoke   # live: real agy calls through your login (spends tokens)
```

The offline suite drives the full adapter against fake `agy` binaries that
speak both wire protocols (`scripts/fake-agy.mjs`, `scripts/fake-agy-acp.mjs`),
including the park/resume loop (and later turns after it), ACP and stream-json
resume, stale-resume fallback, history edits, system-prompt replays, the
permission gate, MCP config install/restore, and chunked replay of large
histories/requests, plus trajectory hydration for large sessions and side
calls. Wire-mode tests cover OpenAI Chat Completions round trips,
tools and tool calls, images, host middleware request/response rewrites,
compression middleware, and middleware that merges roles or strips headers and
top-level fields.

## Attribution

Design and architecture ported from **dsh-claude-agent** by **clioo**
(Copyright (c) 2026 clioo, MIT). This port retargets that design from the
Claude Agent SDK to the Google Antigravity CLI (`agy`) ACP and stream-json
protocols; the `agy`-specific adapter, MCP bridge and protocol parser are new
work (Copyright (c) 2026 Mark Bakhit, MIT).
Trajectory step encoding adapted from **dsh-agy-native** contributors
(Copyright (c) 2026 dsh-agy-native contributors, MIT).

## Security

See [SECURITY.md](SECURITY.md) for what the plugin touches and what it never
does. Report vulnerabilities privately through
[GitHub security advisories](https://github.com/Archmonger/dsh-antigravity-native/security/advisories/new).

## License

[MIT](LICENSE) © 2026 Mark Bakhit. The original design is © 2026 clioo (MIT);
see [Attribution](#attribution).
