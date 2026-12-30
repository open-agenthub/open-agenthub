# Cursor built-in tools

Install the dependencies in `agent-runtime/session-agent`. Use the CLI from the
Cursor image installer and record its version. From the repository root run

```sh
CURSOR_CLI=/path/to/agent node tests/CursorToolsProof/check.cjs
```

This runs the configuration section of the entrypoint in a disposable home.
The real CLI must report all four built-in servers ready. Its MCP commands
cover discovery only, so the script then uses an SDK client to call one tool
on each configured stdio server. A local callback checks the synthetic token
and records the four requests. No account or running hub is needed.
