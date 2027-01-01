# Names of MCP servers with the real CLIs

Runs the start script of Claude Code, Codex or OpenCode unchanged, with three local servers called
"docs.example", "docs_example" and "c/slash". A local model calls every tool it is offered, and a
local hub refuses "docs.example" by its configured name. See docs/mcp-server-names.md.

```sh
# $S: a scratch directory outside the checkout with bin/proot and the pinned CLIs in cli/bin
bash tests/McpNamesProof/run.sh "$S" claude   # or codex, opencode
```

It passes when all three servers are offered, only the other two run their tool, and the hub got the
notice with both names. On a version without the name step Codex and OpenCode offer `docs_example`
alone, and Claude Code offers two servers. Nothing leaves the machine and no account is needed. Needs
Linux, `/opt/session-agent/node_modules` and the ports 18092, 18192 and 17681. OpenClaw and Cursor are
covered by tests/McpEntriesProof.
