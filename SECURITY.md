# Security policy

## What this plugin touches

- **Launches your `agy` binary.** Every model request is made by the
  Antigravity CLI you installed and signed in with, on your machine, under
  your own Google account. The plugin never reads Antigravity's credential
  files, never runs an OAuth flow, and never sits between agy and Google.
- **Writes the harness MCP entry to the Gemini `config/mcp_config.json` for
  the stream-json transport only** (ACP passes the server in `session/new`).
  The entry points at this package's `lib/bridge.mjs`; the file is merged,
  existing servers and unrelated keys are preserved, and dispose removes only
  this plugin's unchanged entry once no live instance needs it. A malformed
  or unreadable file is left untouched and reported instead of overwritten.
- **Writes a permissions file** at `<geminiDir>/<appDataDir>/<cliDirName>/
  settings.json` for ACP launches (and passes the same document inline to
  stream-json) so agy runs in Default mode, denies its sensitive built-ins
  and the workspace roots, allows the harness bridge, and allows file reads
  under agy's lazy MCP schema cache directory. Every existing sibling along
  the schema cache's ancestor chain is denied too (root directories such as
  `/etc`, `/tmp`, `/usr`, non-workspace home directories, the shared Gemini
  config directory, and agy's log/conversation/settings directories), because
  agy's deny rules take precedence over its allow rules.
- **Creates a per-session Unix socket** under `<DSH_HOME>/state/
  antigravity-agent/` while an agy process is alive, with owner-only mode
  `0600`. The first socket line must be `AUTH <per-session token>` or the
  connection is dropped before any MCP traffic; the token is random per
  session and is never persisted. Session records (conversation id + message
  fingerprints, no message text) live in the same directory.
- **Spawns `lib/bridge.mjs` as a child of agy** (agy spawns the MCP server
  from the config entry or the ACP session registration). The bridge only
  authenticates to and forwards tool lists and tool calls over the Unix
  socket back to the DSH process; it has no model access of its own. On ACP
  the socket and token are passed only in the harness MCP server's own env;
  on stream-json they ride agy's environment, which agy forwards to every
  MCP server it spawns (documented residual exposure — prefer ACP when other
  MCP servers are configured).

## What it never does

- It never collects, stores, proxies or replays your Google credentials or
  agy session tokens. The ephemeral local socket token is generated per
  process by this plugin and is unrelated to your Google account.
- It never rewrites the model request, the model's output, or agy's own
  configuration beyond the single MCP server entry described above.
- It never enables agy's built-in tools: the launch settings deny them so
  the harness owns tools, history and approvals. The one deliberate built-in
  allowance is `read_file` under agy's own `<appDataDir>/mcp` cache, needed
  for the lazy MCP schema loader; workspace roots and the existing siblings
  along the schema-cache path are denied in settings. The ACP client
  permission gate always selects allow, because a reject/cancel there ends
  the turn after its reasoning with no reply; policy must be enforced in agy's
  settings. A read that still reaches the gate (for example a file created
  after launch in a directory outside the generated deny list) is allowed.
  Isolation depends on agy honoring the settings document (verified live on
  1.5.31: a workspace `read_file` is denied with "Matches user-configured deny
  rule" and the model recovers), not on a sandbox.

## Reporting

Please report security issues through the repository's private vulnerability
reporting, or to the maintainer listed in `package.json`.
