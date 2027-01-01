# A Claude setup token as an account (#1103)

Every token here is made up; never use a real one with these scripts.

## What the pinned CLI does (`cli/`)

The real Claude Code against a stand-in provider on this machine. `mock.mjs` is its proxy and answers every host.

```bash
npm install --ignore-scripts --prefix <folder> @anthropic-ai/claude-code@<version in agent-runtime/claude/Dockerfile>
export CLAUDE_BIN=<folder>/node_modules/@anthropic-ai/claude-code-linux-x64/claude WORK=<work folder>
bash cli/prepare.sh "$WORK" ../../agent-runtime/claude/mods/agenthub-fleet
node cli/mock.mjs >> "$WORK/events2.jsonl" &               # port 18443
node cli/precedence.mjs                                      # which credential wins
node cli/exposure.mjs                                        # what tools, hooks and MCP servers can read
PROXY_PORT=18453 node cli/mock.mjs >> "$WORK/eventsB.jsonl" & node cli/refusal.mjs        # 401, 403, 429, expiry
PROXY_PORT=18461 node cli/mock.mjs >> "$WORK/events-switch.jsonl" & node cli/tui.mjs switch 18461
```

`tui.mjs` runs `status`, `limit`, `policy`, `model`, `refused` or `switch` in the real terminal; each needs a stand-in
of its own that appends to `events-<case>.jsonl`. What the real provider answers to a setup token is not measured here.

## The session server (`server/`)

The real session server with the real CLI, the hooks as the entrypoint writes them, and a stand-in hub. Needs `proot`, because
the runtime's paths are fixed. `AGENT` is the `agent-runtime` folder, `NODE_PTY` a built `node-pty`.

```bash
PROXY_PORT=18791 node cli/mock.mjs >> "$WORK/ev-server.jsonl" &
export PROXY_PORT=18791 EVENTS=ev-server.jsonl PROOT=$(which proot) AGENT=../../agent-runtime
node server/server.mjs life                     # start, replace, sign in, back, refused, masked; WITH_KEY=1 adds an API key
node server/server.mjs nomod empty              # also 404, 403, none: what is left without the extension (about 2 minutes each)
# SHOW_LOG=1 prints the server's log and the screen to stderr
```

## A hub from before this (`old-hub/`)

`New.cs` and `Old.cs` are two console programs: one references `backend/` of this branch, the other that of the tag `v1.47.0` in a
worktree of its own. `New write <dir>/before.json` prints the account's id, `Old <dir> <id>` changes the secret in the ways the old
hub does, `New check <dir>` says what is left of the token.

## The page

`page.mjs` opens the real frontend against a stand-in hub at 1440 and 390 px, light and dark: the list, the form, what is shown
after storing and replacing, a wrong paste, the removal, the pickers and the notices in a session. It checks that the token is
nowhere in the page, nothing scrolls sideways, and names controls below 24 or 44 px. `sheet.mjs` combines the pictures.
