# FleetPriorityProof (#390)

Proves that a priority fleet message reaches a **busy** Claude session. A child that works
through its task is in one long turn. Before #390 the fleet mod submitted the message as a
plugin prompt, which Claude Code runs only once the session is idle. It arrived after the
whole task, and the hub had already marked the row delivered, so `agent_inbox` was empty.

Generated output (`rig.log`, screens) is not committed. Run the rigs in a scratch directory.

## `server-rig.mjs`: the real session agent

The given `agent-runtime` tree is mounted with proot as `/opt/session-agent`, with a private `/tmp`.
Its `session-agent/server.js` starts the real Claude Code through the real claude driver, with the
real agenthub-fleet mod from that tree. A stand-in hub treats each delivery answer as
`SessionMessageDelivery` does: `queued-for-mod`/`pty`/`chat` mark the row delivered, and anything
else leaves it for `agent_inbox`. A mock Messages API keeps the initial task busy with `STEPS`
Bash calls of `SLEEP_S` seconds each.

```bash
# proot: curl -fsSL -o $S/proot https://proot.gitlab.io/proot/bin/proot && chmod +x $S/proot
(cd agent-runtime/session-agent && npm ci --ignore-scripts)   # node-pty comes from /opt/session-agent
PROOT=$S/proot node tests/FleetPriorityProof/server-rig.mjs agent-runtime $S/after
PROOT=$S/proot MODE=autonomous node tests/FleetPriorityProof/server-rig.mjs agent-runtime $S/after-auto
PROOT=$S/proot CASE=lastanswer STEPS=1 SLEEP_S=4 node tests/FleetPriorityProof/server-rig.mjs agent-runtime $S/after-last
PROOT=$S/proot DENY_APPEND=1 node tests/FleetPriorityProof/server-rig.mjs agent-runtime $S/after-deny
# before: the same against a detached worktree of main (copy session-agent/node_modules into it)
PROOT=$S/proot node tests/FleetPriorityProof/server-rig.mjs $S/main-wt/agent-runtime $S/before
```

The `SUMMARY` line gives the pod's answer, when the model first saw the message (relative to the
send), when the turn ended, and what is left in the hub inbox. Results with Claude Code 2.1.316:

| case | main | branch |
|---|---|---|
| busy, interactive | `queued-for-mod` in 12 ms; seen 33.3 s after the send = after the turn | `queued-for-mod` after the ack (2.9 s); seen 6.2 s after the send, next request |
| busy, autonomous `-p` | seen 33.2 s, after the turn | seen 6.1 s |
| sent while the last answer streams | — | seen 6.3 s, at the turn's end; body once plus a pointer |
| append refused (`DENY_APPEND=1`) | — | `unavailable`/`mod_not_injected`; row stays in the inbox |

## `tui-busy-rig.mjs`: Codex and OpenCode have no such gap

This is the `fleet-delivery-real-cli-rig` skill's `rig.mjs` with a `busy` scenario: the pinned TUI
runs in the real `common/server.js` PTY, and a mock model keeps a LONGJOB turn busy for three 10 s
model calls. A priority message is pasted 3 s into the first one. Layout and commands are in the
file header (`SCENARIO=busy`, plus `AGENT=opencode` for OpenCode). Measured:

- Codex 0.166.0: answered `pty`. The message was in request #2, 0.4 s after the send: Codex
  dropped the sampling in flight and sent it again with the message, in the same turn.
- OpenCode 1.18.35: answered `pty`. The message was in request #2, 7.1 s after the send: the
  request right after the first tool result, in the same turn.

Not measured: a send while a long *tool* runs, since exec needs a sandbox the pod cannot provide.

## `busy-rig.mjs`: the mod alone

No session agent: a stand-in mod inbox and the real CLI via `script(1)`, with `--plugin-dir`.
Use it to iterate on the mod quickly. Rewrite the port in a copy of the mod first:
`sed -i 's/127.0.0.1:7681/127.0.0.1:17681/' <copy>/hooks/register.js`.

`late` and `late-error` cover the notice about an unread message (#997). A message is appended, then
an interrupt ends the turn. In `late` the next turn reads both, so no notice may follow. In
`late-error` the API refuses that turn's requests, so the notice has to come. The exit code says
whether it was right. `DELAY_MS=50` holds the end of the turn back, as a loaded session does; without
it the old mod's notice joined the next turn instead of following it.

```bash
DELAY_MS=50 STEPS=3 SLEEP_S=14 node tests/FleetPriorityProof/busy-rig.mjs <copy> late
```

Pitfalls: strip inherited `CLAUDE*`/`AGENTHUB*`/`ANTHROPIC*` variables (both rigs do), and do not
set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which turns the mod's `$.http.fetch` off.

## Normal messages during a Claude turn (#877)

Use the same isolated runtime setup as above. Set CLAUDE_DIR to the directory
containing the pinned executable if it is outside the standard search path.
Give every case its own new scratch directory under the home directory.
The hub and model are local stand-ins. The agent, plugin and CLI are real.

```bash
export PLAIN=1 PROOT="$S/proot"
LEGACY=1 STEPS=6 SLEEP_S=30 WAIT_S=235 node tests/FleetPriorityProof/server-rig.mjs agent-runtime "$S/legacy"
STEPS=6 SLEEP_S=30 WAIT_S=235 node tests/FleetPriorityProof/server-rig.mjs agent-runtime "$S/plain"
for scenario in pair inbox push lastanswer cli pod; do
  CASE="$scenario" STEPS=2 SLEEP_S=8 node tests/FleetPriorityProof/server-rig.mjs agent-runtime "$S/$scenario"
done
```

The legacy case omits the hub capability. The new cases assert the initial
next-turn response, number of takes, maximum body copies per model context
and final inbox state. The inbox case reads twice during a turn. The push
case promotes the stored id as Send now does. The CLI case restarts through
a synthetic credential replacement in the private home. The pod case kills
the isolated process group and starts a new session agent and CLI with a
fresh home and native id. The hub retains its row. This tests process loss
without requiring a cluster. The plugin suite separately drives the inbox
command and prompt hook with the pinned CLI test kit.
