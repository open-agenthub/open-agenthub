# A Claude setup token as an account (#1103): measurements and design

No product code. Every token here is made up; never use a real one with these scripts.

## What the pinned CLI does (`cli/`)

The real Claude Code against a stand-in provider on this machine. `mock.mjs` is its proxy and answers every host.

```bash
npm install --ignore-scripts --prefix <folder> @anthropic-ai/claude-code@<version in agent-runtime/claude/Dockerfile>
export CLAUDE_BIN=<folder>/node_modules/@anthropic-ai/claude-code-linux-x64/claude WORK=<work folder>
bash cli/prepare.sh "$WORK" ../../agent-runtime/claude/mods/agenthub-fleet
node cli/mock.mjs &                                          # port 18443
node cli/precedence.mjs                                      # which credential wins
node cli/exposure.mjs                                        # what tools, hooks and MCP servers can read
PROXY_PORT=18453 EVENTS=eventsB.jsonl node cli/mock.mjs & node cli/refusal.mjs      # 401, 403, 429, expiry
PROXY_PORT=18461 EVENTS=events-switch.jsonl node cli/mock.mjs & node cli/tui.mjs switch 18461
```

`tui.mjs` runs `status`, `limit`, `policy`, `model`, `refused` or `switch` in the real terminal; each needs a stand-in
of its own with the matching `EVENTS`. What the real provider answers to a setup token is not measured here.

## The design

`page.mjs` puts `AccountsPane.vue` into the real settings page while it is served and takes the pictures;
`sheet.mjs` combines them.
