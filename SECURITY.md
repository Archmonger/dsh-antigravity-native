# Security policy

## What this plugin touches

- **Launches your `agy` binary.** Every model request is made by the
  Antigravity CLI you installed and signed in with, on your machine, under
  your own Google account. The plugin never reads Antigravity's credential
  files, never runs an OAuth flow, and never sits between agy and Google.
- **Writes one entry to `~/.gemini/config/mcp_config.json`** while loaded
  (agy discovers MCP servers only from that global file). The entry points
  at this package's `lib/bridge.mjs`; the file is merged on write and
  restored byte-for-byte on dispose, including when it did not exist before.
- **Creates a per-session Unix socket** under `<DSH_HOME>/state/
  antigravity-agent/` while an agy process is alive, and session records
  (conversation id + message fingerprints, no message text) in the same
  directory.
- **Spawns `lib/bridge.mjs` as a child of agy** (agy spawns the MCP server
  from the config entry). The bridge only forwards tool lists and tool calls
  over the Unix socket back to the DSH process; it has no model access of
  its own.

## What it never does

- It never collects, stores, proxies or replays your Google credentials or
  session tokens.
- It never rewrites the model request, the model's output, or agy's own
  configuration beyond the single MCP server entry described above.
- It never enables agy's built-in tools: the launch settings deny them so
  the harness owns tools, history and approvals.

## Reporting

Please report security issues through the repository's private vulnerability
reporting, or to the maintainer listed in `package.json`.
