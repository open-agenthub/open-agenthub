# decision_request end to end (#613)

A real pinned CLI calls `decision_request` through the real in-pod `agenthub_sessions` MCP server.
The calls go to the real backend controllers on a real Postgres. People answer over the real HTTP
API with roles taken from real session shares.

| Piece | What runs |
|---|---|
| Hub | `Host/`: `InternalController` (callback-token auth) and `DecisionsController`, `PostgresDecisionRequestStore`, `PostgresSessionStore`, `SessionShareStore` + `SessionAccessService` (licence stubbed on), `DecisionRequestService`. The sign-in is a stand-in: the `X-Proof-User` header names the user. Relays are a recording notifier and observer that print to the host log. |
| Sessions | `s-claude` and `s-codex`, owned by `alice`. `carol` is a Collaborator and `victor` a Viewer (direct shares). `mallory` has no access. |
| MCP | `agent-runtime/sessions/server.mjs` of the checkout under test, over stdio. Codex gets the block that `codex/mcp-config.js` (`MCP_CONFIG_JS`) generates. |
| CLI | the pinned Claude Code (`claude -p`) or Codex (`codex exec`) |
| Model | `model.mjs`: a scripted mock. It loads the deferred tool (Claude: `ToolSearch`, Codex: `tool_search`), calls `decision_request`, and then repeats the tool result. |

`proof.mjs` checks the following:
- the request reaches the owner's inbox with its options, urgency and multi-line context;
- the session is flagged as waiting;
- a viewer sees the request but gets 403 when answering;
- a stranger gets 404 and does not have it in their inbox;
- the collaborator answers after `ANSWER_AFTER` seconds, and the owner's later answer gets 409;
- the CLI's tool result carries the collaborator's answer and name;
- the history records who answered, where and when;
- the waiting flag is cleared.

## Run

```sh
# dotnet 10 and Postgres 15 rootless: see the rootless-postgres-backend-tests skill
createdb -h 127.0.0.1 -p 54329 -U postgres proof613
dotnet build tests/DecisionRequestProof/Host -o $S/host
ConnectionStrings__Postgres="Host=127.0.0.1;Port=54329;Username=postgres;Database=proof613" dotnet $S/host/Host.dll &
npm i --prefix $S/clis @anthropic-ai/claude-code@<claude/Dockerfile pin> @openai/codex@<codex/Dockerfile pin>
mkdir -p $S/rt && cp -r agent-runtime/sessions $S/rt/ && ln -s $PWD/agent-runtime/session-agent/node_modules $S/rt/node_modules
node tests/DecisionRequestProof/model.mjs 18613 $S/out &      # restart with a fresh out dir per run
AGENT=claude RUNTIME=$S/rt CLI_BIN=$S/clis/node_modules/.bin OUT=$S/out ANSWER_AFTER=75 node tests/DecisionRequestProof/proof.mjs
AGENT=codex  RUNTIME=$S/rt CLI_BIN=$S/clis/node_modules/.bin OUT=$S/out MCP_CONFIG_JS=agent-runtime/codex/mcp-config.js \
  ANSWER_AFTER=75 node tests/DecisionRequestProof/proof.mjs
```

## In Chromium (#613 part B)

`browser.mjs` answers from the real web app while the CLI waits (`proof.mjs` with
`ANSWER_BY=browser ANSWER_AFTER=0`). The host listens on `PROOF_URL` (8081: a session pod already
has its own server on 8080). Vite runs with `vite.proof.config.mjs` from this directory so `/api` reaches it.
Requests without `X-Proof-User` act as the user last chosen with `POST /__as/{user}`. The script
seeds a tool approval on the other session, then:
- a viewer gets the decision without controls and is not shown the approval;
- the owner sees the question, context, urgency, deadline and order, and the sidebar count;
- on a phone the answer buttons are full-width 44 px targets;
- keyboard only: `a` allows the approval and `2` answers the decision;
- afterwards the list and the count are empty, and the page has no errors.

```sh
cd frontend && npx vite --config ../tests/DecisionRequestProof/vite.proof.config.mjs --host 0.0.0.0 --port 5173 --strictPort &
CDP=http://<browser pod>:9222 APP=http://<this pod>:5173 HOST=http://127.0.0.1:8081 OUT=$S/out \
  NODE_PATH=<dir>/node_modules node tests/DecisionRequestProof/browser.mjs   # playwright-core there
```

`WAIT_MINUTES` (model) sets the tool's `waitMinutes`. `EXIT_WAIT_MS` (proof) sets how long the
script waits for the CLI after the answer. The script prints one `RESULT {...}` line.

## In Telegram and Slack (#613 part C)

`RelayHost/` is the same host plus the real relays: `TelegramDecisionRelay` and
`SlackDecisionRelay`, `TelegramUpdateService` long-polling `getUpdates`, and
`SlackSocketModeService` on a Socket Mode WebSocket. The relays talk to in-process stand-ins of the
Bot API and the Slack Web API. Outbound `https://api.telegram.org` and `https://slack.com` calls
are redirected to the stand-ins, so nothing leaves the pod. `alice`'s account is linked to Telegram
chat 5, and each session has a Slack thread. `POST /__tg/update` and `POST /__slack/envelope`
inject what a person does in the chat apps. `GET /__relay/calls` returns everything that was posted.

`relay.mjs` acts in the chat apps while the CLI waits (`proof.mjs` with `ANSWER_BY=browser
ANSWERER=… ANSWER_VIA=…`). It checks:
- both relays posted the question, context and options as buttons (Telegram adds the reply hint,
  Slack adds the own-words button and hint).
- `VIA=slack`: a viewer's and a stranger's clicks answer nothing and are told privately; the
  collaborator's click answers.
- `VIA=telegram`: the owner's button answers, and a late Slack click is told the request is closed.
- either way, both copies then say who decided and through which app, with no buttons left.
- nothing was typed into a terminal.

```sh
dotnet build tests/DecisionRequestProof/RelayHost -o $S/relayhost
PROOF_URL=http://127.0.0.1:8613 ConnectionStrings__Postgres="…;Database=proof613c" dotnet $S/relayhost/RelayHost.dll > $S/host.log &
AGENT=claude … ANSWER_BY=browser ANSWERER=carol ANSWER_VIA=slack ANSWER_AFTER=0 node tests/DecisionRequestProof/proof.mjs &
HOST=http://127.0.0.1:8613 SESSION=s-claude VIA=slack HOST_LOG=$S/host.log node tests/DecisionRequestProof/relay.mjs
```

## In the person's own words (#795)

`model.mjs` sends no `allowText`, so these runs prove the default; `ALLOW_TEXT=0` makes the request a
strict gate. `ANSWER_TEXT="…"` makes every script answer with that text instead of an option:

- `proof.mjs` (`ANSWER_BY` unset) answers over the API. It checks that the CLI's tool result has
  `freeText`, the question and "The person answered in their own words: …", and no `option`.
- `relay.mjs` replies to the Telegram prompt (`VIA=telegram`), or answers in Slack (`VIA=slack`)
  through the modal. A plain "show me the logs" in the session thread must reach the terminal and
  answer nothing. With `SLACK_THREAD=0` on `RelayHost/` (fresh database) the prompt has a thread of
  its own and is answered by a reply there; a late reply is told so. A viewer's and a stranger's
  answers are refused either way.
- `freetext.mjs` answers in its own headless Chromium: `SURFACE=inbox` by keyboard, `SURFACE=session`
  by touch at 390 px. It measures the controls, on the phone's Home
  those of two open requests against the navigation bar, and takes the screenshots.

```sh
AGENT=claude … ANSWER_BY=browser ANSWERER=alice ANSWER_AFTER=0 ANSWER_TEXT="Only the API" node tests/DecisionRequestProof/proof.mjs &
APP=http://127.0.0.1:5173 HOST=http://127.0.0.1:8081 SESSION=s-claude SURFACE=inbox ANSWER_TEXT="Only the API" \
  OUT=$S/out PW=<dir with node_modules/playwright> node tests/DecisionRequestProof/freetext.mjs
```

For "before" pictures, run the `Host/` and the web app of the older build (`HOST=` also sets where Vite
sends `/api`) and add `SHOTS_ONLY=1 TAG=before`.

Use a fresh host for exact notice counts. `SlackSenderGate` tells each refused sender only once
per session, and only in memory.
