# A run that stops at a sign-in

Proof for #975 ([`docs/scheduled-browser.md`](../../docs/scheduled-browser.md), *A run that cannot go on*).

| Real | Played by `proof.mjs` |
|---|---|
| two hub processes with the controllers, run reports, browser service and locks; PostgreSQL | which run is going; starting and removing the browser's pod |
| the session agent, the Claude Code CLI, the browser server | the model: a fixed list of tool calls |
| `browser-runtime/supervisor.mjs` and Chromium | a site that asks for a code |

The first hub is killed right after it has stored the block, so the second one has to handle the end of the run. Then the
next run starts, and a late request of the first one arrives.

```bash
export AGENTHUB_TEST_POSTGRES_CONNECTION_STRING="Host=127.0.0.1;Username=postgres;Database=postgres"
export AGENTHUB_TEST_BROWSER_EXECUTABLE=/path/to/chrome
(cd browser-runtime && npm ci --ignore-scripts); (cd agent-runtime/session-agent && npm ci)
dotnet build tests/BrowserBlockedProof
HUB=$PWD/tests/BrowserBlockedProof/bin/Debug/net10.0/BrowserBlockedProof.dll CLAUDE=$(which claude) \
  MODULES=agent-runtime/session-agent/node_modules node tests/BrowserBlockedProof/proof.mjs     # about 10 s
```

It makes its own database schema and folder and removes both. `VERBOSE=1` prints what the session agent wrote. The CLI gets a
home and a key of its own; no account is used. Ports 6081 and, for the session agent, a free one have to be available.

Not covered: whether a real model calls the tool at the right moment, the other agent CLIs, a real cluster.
