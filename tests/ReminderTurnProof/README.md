# Reminder turn proof (#1090)

What the real CLIs report to the hub when the skill reminder continues a turn. Each script starts
the CLI in a PTY with this checkout's hooks, a stand-in model and a stand-in hub, and prints every
raw hook payload, every call to the hub and, at the end, what was sent as a message. No login, no
container and no root needed. The model's answers are fixed, so a run shows which answer was sent.

```bash
node claude.mjs plain        # Claude Code from PATH, or CLAUDE_BIN; waits a minute for the idle notice
CODEX_BIN=<codex> node codex.mjs plain
```

The scenarios are listed at the top of each script. `PROOF_TMP` chooses where the temporary homes
and the recorded screens go, `RUNTIME_SOURCE` runs another checkout's `agent-runtime`.

Differences from a session pod: Codex reads the hooks from its user configuration instead of
`/etc/codex`, and the approval hooks are left out. Cursor is not covered, its CLI needs a login.
