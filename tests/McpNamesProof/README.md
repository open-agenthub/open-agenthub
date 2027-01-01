# Names of MCP servers with the real CLIs

Runs the start script of Claude Code, Codex or OpenCode unchanged, with five local servers called
"docs.example", "docs_example", "c/slash", "x-y" and "x_y". A local model calls every tool it is offered, and a
local hub refuses "docs.example" and "x-y" by their configured names. See docs/mcp-server-names.md.

```sh
# $S: a scratch directory outside the checkout with bin/proot and the pinned CLIs in cli/bin
bash tests/McpNamesProof/run.sh "$S" claude   # or codex, opencode
```

It passes when all five servers are offered, only the other three run their tool, and the hub got the
notice with both names. On a version without the name step Codex and OpenCode leave out the names
with "." and "/", Claude Code one of the two that look alike, and Codex adds a hash to "x-y" and "x_y". Nothing leaves the machine and no account is needed. Needs
Linux, `/opt/session-agent/node_modules` and the ports 18092, 18192 and 17681. OpenClaw and Cursor are
covered by tests/McpEntriesProof.
