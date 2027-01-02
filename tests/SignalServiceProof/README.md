# Signal against the real signal-cli-rest-api

Shows that an owner gets the agent's questions in Signal and can answer a permission prompt there
([docs/chat-relay.md](../../docs/chat-relay.md)). The hub, PostgreSQL and `signal-cli-rest-api` are real. Only
`signal-cli` behind it is a stand-in on its JSON-RPC socket, because sending needs a registered phone number. All
numbers are made up.

With a licence key it also shows the copies for Collaborators
([docs/session-sharing.md](../../docs/session-sharing.md)): who gets one, that the first answer counts, that a
Collaborator cannot decide about a command, `!off`, and a removed share. The same for people who come in through
a group, a project or a parent session and switched messages on.

The proof supplies each failure reason on the local socket. With 0.102 the service returns HTTP 201 and a
timestamp even when a recipient failed. These checks cover the service response format. They do not measure
which failures occur on a real network.

The tests of the backend answer for the service themselves. They answered with a number where the service sends a
string, so they passed while nothing worked. This proof takes the answer from the program that we ship.

```bash
# signal-cli-rest-api: /usr/bin/signal-cli-rest-api of the image in helm/open-agenthub/values.yaml
dotnet build backend -o /tmp/hub
PROOF_DB="Host=127.0.0.1;Port=5432;Username=postgres;Database=<empty database>" \
PSQL="psql -h 127.0.0.1 -U postgres -d <the same database>" \
  node tests/SignalServiceProof/proof.mjs /tmp/hub/AgentHub.Api.dll ./signal-cli-rest-api
```

With the copies: build the hub with `tests/EnterpriseGroupsProof/build-test-backend.sh /tmp/hub` and add
`/tmp/hub/licence-key.pem` as third argument.

`receiving.mjs <signal-cli-rest-api> <on-start|manual>` counts which messages arrive with two backends, after a restart of
the backend and after one of signal-cli. It needs no hub, and a program from 0.102.

Not covered: Signal itself, and the delivery of an answer into a terminal, which needs a pod.

## Session notice

The last checks use the owner's session API, the receipt table and the number of attempts on the socket.
Use an empty database. The JSON-RPC stand-in simulates one rejected send and a network failure followed by success.

For the layout, start the frontend dev server and run `node tests/SignalServiceProof/browser.mjs`
from the repository root with OUT pointing at an existing screenshot directory and PLAYWRIGHT_FROM
at the absolute package.json of a local playwright-core installation with Chromium. ORIGIN defaults to
http://127.0.0.1:5173. Run with `--before` against the previous UI for comparison. The API and terminal are
fixtures here. Check both themes at 390 and 1440 pixels.
