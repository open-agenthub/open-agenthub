# A project's own MCP file and the built-in servers in Cursor

```sh
CURSOR_CLI=/path/to/agent node tests/CursorProjectMcpProof/check.cjs
```

Use the CLI from the Cursor image installer. The image does not pin it, so repeat this when a new version behaves differently.

In a disposable home with all five built-in names, the script makes projects with and without entries of the same names. For
each it compares what `cursor/project-mcp.js` finds with what `agent mcp list` reports: the file in the start directory, at the
repository root, in a parent, in a repository further down, with comments, as a link, and with entries that Cursor drops.

Then it starts `agent -p` with the flags of our runtime and records which servers are started. `--approve-mcps`, which the
runtime never passes, is the control: only then is the project's server started. A local endpoint and a synthetic key stand in
for the account. The CLI starts its servers before it asks for a model, and ends there.

Not covered: a session that gets as far as a model. In the terminal UI with `--trust`, the CLI was seen asking for approval first.
