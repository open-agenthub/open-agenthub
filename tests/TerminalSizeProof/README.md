# Terminal size and unsent drafts

Use the pinned executables and PTY dependencies from ../ModelSwitchProof.
Set XTERM to the directory containing node_modules/@xterm/headless and node-pty,
CLIS to the parent of node_modules/.bin and CLAUDE_BIN to the absolute executable.
In an isolated test environment with no account, run these separately.

```sh
node tests/TerminalSizeProof/draft.mjs claude
node tests/TerminalSizeProof/draft.mjs codex
```

The loopback fixture uses a temporary home. The check types a draft once, without
Enter, and reads it back at the prompt after each real PTY resize.

For the page, start Vite from frontend and set ORIGIN to its URL and PLAYWRIGHT_FROM
to the absolute package.json beside a Playwright Core install with Chromium.
Run `node tests/TerminalSizeProof/page.mjs`. The real page uses a fixture session
and records outgoing WebSocket frames. A 320 px viewport reduction simulates the
keyboard on touch screens. No account or cluster is needed.
