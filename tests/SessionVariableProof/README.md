# Session variable presence

Install the runtime dependencies in `agent-runtime/session-agent`. From the root,
run `node tests/SessionVariableProof/check.mjs` with the runtime CLIs on PATH.
Override executable paths with CLAUDE_CLI, CURSOR_CLI, OPENCODE_CLI, OPENCLAW_CLI
and CODEX_CLI. Pass provider names in lower case to run a subset.

Each CLI gets a fresh home, a synthetic variable and the sessions server.
A probe in a temporary copy runs the real list and request handlers in the
CLI-launched MCP process with synthetic metadata. It checks a delivered name,
an optional name missing at startup and a name added later. Only booleans are
written as results. The script checks generated configuration and CLI output
for the synthetic marker. Codex uses a loopback model response. The other
CLIs use MCP discovery. No account, deployed session or real secret is needed.

For file delivery and the transition on restart, run
`node --test test/sessions-secrets.test.js` in `agent-runtime/session-agent`.
