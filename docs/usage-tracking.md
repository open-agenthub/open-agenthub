# Usage tracking: tokens for everyone, money only where someone pays

The Usage page and `GET /api/usage/*` show what each session consumed. This file records where
the numbers come from and how the hub decides whether a number is money. The data is
owner-scoped: every query filters on the caller's owner, and the owner of a row comes from the
sessions registry, never from the payload that delivered the numbers.

A report carries totals or deltas without a reliable time for each charge. While the session still exists,
late API costs count toward the current owner’s budget for the reporting month. Splitting them would require
timestamps the reports do not supply. Reports lock the session before writing session usage and
then monthly totals, matching the order in which handover moves them. For a deleted session,
the retained usage row supplies the accounting owner.

## Who pays is decided by what the pod got, not by the reported cost

Claude Code exports `claude_code.cost.usage` over OpenTelemetry. The hub used to treat that figure
as the bill whenever it was above zero (`ApiBilled = AuthMode == "ApiKey" || CostUsd > 0`), on the
assumption — written into `ClaudePricing` — that a subscription session reports 0.

That assumption is wrong. Against a recording mock model (`tests/UsageProof/mock-model.mjs`, OTLP
decoded with `tests/UsageProof/otlp-dump.mjs`), Claude Code 2.1.287 exported **$0.003255** for one
identical turn both with `ANTHROPIC_API_KEY` (request carried `x-api-key`) and with a subscription
login (request carried an OAuth bearer token). The CLI prices tokens from its own table whatever
the credential. So every subscription session counted as API spend: in the per-session table, in
the "API cost" total, and in `usage_monthly`, which feeds the monthly API budget. Enough
subscription use could block a person's real API-key sessions.

Now `UsageBilling` classifies each report:

| Session auth mode | Billing | Counts as spend |
|---|---|---|
| `ApiKey` | `api` | yes — the cost the CLI reported |
| `Subscription` | `subscription` | no |
| `CustomEndpoint` | `custom` | no (self-hosted, no provider bill) |
| `Auto`, unattended (`autonomous`/`scheduled`) | `api` if an API key is stored, else `subscription` | if `api` |
| `Auto`, interactive, key and login stored | `unknown` | no |
| `Auto`, interactive, only a key stored | `api` | yes |

The `Auto` rows come from the pinned CLI, not from guesswork:

- `claude -p` (unattended) with both a login and `ANTHROPIC_API_KEY` sent `x-api-key`: the key wins.
- The interactive TUI with both asks *"Detected a custom API key in your environment. Do you want
  to use this API key?"* with **No** preselected (`tests/UsageProof/claude-auto-tui.mjs`). The person's
  answer decides, and the hub never sees it. Such a session is `unknown`: its tokens show, it does
  not count against the API budget, and its row says the CLI chose. With only a key stored, the
  key is the one way the session can work, so it is `api`.

**The decision is hub-side state only.** Each start computes the classification from what the
hub mounts (`UsageBilling.ForPod`) and stores it on the session row (`sessions.usage_billing`).
Ingest reads the auth mode and that column, nothing else. The first version of this change sent
the label to the pod as an OTLP resource attribute and read it back from the metrics. That was
rejected in review: ingest resolves session identity from its callback credential, while a
`billing` attribute or a `user.id` is sender-provided metadata. A test posts a payload that
claims a subscription and a different owner for an API-key session; neither changes the result.
The pod cannot change the column either. Its service account has no bindings and no mounted
token, which `tests/helm/agent-service-account.ps1` checks against the rendered chart with every
RBAC-adding feature switched on.

**The start gate uses the same classification.** `UsageLimitService.EnsureCanStartAsync` takes
the billing `ForPod` computes for the start, on create, resume, runtime update and restart alike.
So an unattended Auto run with a stored key is refused over budget, even with a login stored.
Before, a stored login let it through, while the CLI then billed the key.

The gate covers every agent whose CLI reports a cost (`UsageBilling.ReportsCost`): Claude Code,
OpenCode and OpenClaw (#282). After #279 the API-key cost of OpenCode and OpenClaw counted in the
budget, but only Claude starts were refused, so an OpenCode session could keep spending past the
limit its own usage had reached (`tests/UsageProof/check-gate.sh` against `origin/main`). Codex
and Cursor stay ungated. Codex reports tokens only and Cursor nothing, so their API use never adds
to the budget. Gating them would refuse a session for spend it is not part of.
**Alternative considered:** gate every API-key start whatever the agent. Rejected, because it turns
a limit on recorded spend into a blanket switch for agents whose spend is invisible to it.

**Alternative considered:** read the credential the CLI actually used from its own state (Claude
keeps approved and rejected key suffixes in `~/.claude.json`). Rejected: that is key material, and
the session agent must send the hub only numeric usage, never credentials.

**Alternative considered:** keep `cost > 0` and subtract an estimate for subscription sessions.
Rejected: it keeps a price table in the decision, and a price table cannot tell who was billed.

## Where the numbers come from, per CLI

Each CLI already records its own usage. The hub reads that record and does not count tokens
itself. Claude Code exports OTLP metrics, which the hub has ingested since before this change.
The others write files, which the session agent reads on its 30-second persistence tick
(`driver.readUsage`, `agent-runtime/common/usage.js`). It posts the session's **cumulative
totals** to `POST /internal/sessions/{id}/usage`, and again on exit. The exit report matters:
an autonomous run is often shorter than one tick.

Verified against the pinned versions with a recording mock model that answers every request
with input 1000 (600 of it cached) and output 50 (20 of it reasoning):

| CLI (pin) | Source | Tokens | Turns | Cost | Recorded |
|---|---|---|---|---|---|
| Claude Code 2.1.287 | OTLP `claude_code.token.usage` / `.cost.usage` | input (uncached), output, cacheRead, cacheCreation, per model | not exported | its price table, **for a subscription too** | yes, needs `telemetry.enabled` |
| Codex 0.160.0 | `$CODEX_HOME/sessions/**/rollout-*.jsonl`: one `token_usage_record` per response (`response_id`), `event_msg` `task_started` per turn | `input_tokens` **includes** cached, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens` incl. `reasoning_output_tokens` | yes | none | yes |
| OpenCode 1.18.35 | `~/.opencode/opencode.db` (SQLite), `message.data` of assistant messages | `tokens.input` (uncached), `tokens.output` **excl.** `tokens.reasoning`, `tokens.cache.read/write` | user messages of top-level sessions | `cost` from its model price table | yes |
| OpenClaw 2026.7.1-2 | `~/.openclaw/agents/*/sessions/<id>.jsonl`, `message.usage` of assistant entries | `input` (uncached), `output` incl. `reasoningTokens`, `cacheRead`, `cacheWrite` | user messages | `usage.cost.total` from its price table | yes |
| Cursor | — | — | — | — | no |

All three file readers produced the same totals from that run: 400 uncached input, 600 cache
reads, 50 output (20 of it reasoning), 1 turn. The CLIs disagree on what "input" and "output"
contain, and each reader maps its CLI onto the hub's buckets. Input excludes the cache, and output
includes reasoning, as providers bill it.

- **Codex** de-duplicates by `thread_id` + `response_id`, and reads every rollout under the
  session's `CODEX_HOME` plus `archived_sessions/`. The home is per session and travels in the
  state archive, so a `/new` thread or a `codex` started in the shell tab counts too. Codex
  computes no price. An API-key Codex session therefore shows "not reported" and does not count
  against the budget. A Codex price table in the hub was rejected: it would turn tokens into a
  number nobody billed, which is the mistake this file is about.
- **OpenCode** is one aggregate query per tick over its database, through `node:sqlite` read-only.
  The database is the only place OpenCode keeps usage. Its policy plugin sees `message.updated`
  too, but a plugin restarts with every process and would have to rebuild the history from the
  same database anyway. Two things verified end to end (`tests/UsageProof/prove-opencode-openclaw.sh`):
  - OpenCode prices a subscription session from its table just as Claude Code does, so its cost
    counts only for `api`.
  - OpenCode's database does not record its title-generation request. One `opencode run` made two
    model requests and recorded one, so OpenCode usage is what OpenCode itself counts, slightly
    below what the provider sees.
- **OpenClaw** skips the `.trajectory.jsonl` beside each session file. It repeats the same
  responses and would double every count.
- **Cursor** is not recorded. The CLI cannot be run without a real API key ("The provided API key
  is invalid"), so no file or event could be verified, and nothing is read on a guess.

The readers are incremental. They keep each JSONL file's offset and parse only appended lines.
A rollout of a long session is many megabytes, and re-reading it every 30 seconds would cost CPU
in every pod. A file that got shorter was rewritten and is read again from the start.

**Totals, not deltas.** The hub stores the previous report (`rep_*` columns) and adds only the
difference, so a lost or repeated report neither drops nor double-counts usage. If any total
goes down, the CLI's record started over (a fresh pod without the archived state), and the whole
report counts as new, the same rule as the pod resource counters. Owner and billing come from the
session record. A report for a Claude session is ignored, because its tokens already arrive over
OTLP and would be counted twice.

**What leaves the pod.** Only the seven numbers: `inputTokens`, `outputTokens`,
`cacheReadTokens`, `cacheCreationTokens`, `reasoningTokens`, `turns` and `costUsd`. The
files these come from hold the whole conversation. `common/server.js` therefore rebuilds the
body from that fixed list whatever a driver returns, and `usage.test.js` /
`common-server-usage.test.js` feed prompts, answers and session titles through every reader and
assert that none of it reaches the request.

## What is stored

`session_usage.cost_usd` stays what the CLI reported, kept for reference. `api_cost_usd` holds the
reported cost of the API-billed part only, and is what the "API cost" total, the per-row money and
`usage_monthly` (the budget) use. The classification is applied per report, so a session whose
billing changes mid-life, such as an Auto run converted to interactive, splits correctly.

Rows written before this change are classified once at startup (`billing IS NULL`): an `ApiKey`
row keeps its cost as spend, a `Subscription` row does not, and an old `Auto` row becomes
`unknown`. The current month's `usage_monthly` total is not rewritten. It has no per-session
breakdown to correct from, so subscription cost already counted this month stays counted until the
month rolls over.

## What the UI shows

- **API cost**: money, labelled as reported by the CLI (`Claude Code`, …), for `api` rows only.
- **Subscription usage**: tokens and, where the CLI records them (not Claude's OTLP), turns. **No dollar amount.** The
  previous "Covered by subscription ~$X" card showed a price-table estimate as if it were a value
  received. Nobody pays it, and next to real spend it read as a bill. `estimatedCostUsd` and
  `subscriptionEstimatedCostUsd` stay in the API, documented as estimates, but the UI no longer
  shows them.
- Rows that are `custom` or `unknown` show a pill and no money. An `unknown` row's tooltip names
  the cost the CLI reported, so it can still be found.

## Session telemetry credentials

OTLP ingest requires `X-Agent-Token` and resolves the session through the same callback-token
registry as the other internal routes. The full parsed batch must match that session before
any delta is stored; invalid credentials return 401 and mismatched batches return 400.
Claude receives `OTEL_EXPORTER_OTLP_HEADERS` from the pod factory only when exporting to the
hub's internal OTLP route. The deployment-wide `telemetry.otlpEndpoint` chart value maps to
`AgentHub:TelemetryOtlpEndpoint`; it is not a per-session option. A different collector endpoint
receives no callback credential, and its exports do not count usage in AgentHub. Forwarding
from a custom collector to the hub is not supported; a collector-specific credential would
need a separate design. Sending the callback credential to a collector was rejected because
that credential also authorizes other session callbacks.

Codex, Cursor, OpenClaw and OpenCode have no OTLP exporter configured by the runtime. Their
common usage reporter uses the credential on `/internal/sessions/{id}/usage` instead. Cursor
currently has no usage reader. No anonymous compatibility mode is needed: the configured Claude
exporter supports the header directly. Using a payload identity or permitting headerless reports
was rejected because callback credentials already define attribution for internal reporting.
Existing running Claude pods need a restart to receive the new exporter environment.

`tests/TelemetryAuthProof` records the real CLI/HTTP/Postgres proof procedure; the backend suite
also exercises credential validation and atomic batch rejection against real Postgres stores.

## Claude API estimates (#722)

For new telemetry, `ClaudePricing` uses the standard USD rates in the
[public API price table](https://platform.claude.com/docs/en/about-claude/pricing)
checked on 2026-12-22. The usage store adds each estimate when it ingests a delta.
Changing the table leaves previously recorded amounts intact.

A single cache-read multiplier would overprice newer models. For example, a million
Opus 5.6 cache hits cost $0.20 at a $4 input rate. Sonnet 5 and 5.6 share input and
output rates but charge $0.20 and $0.10 respectively per million hits. We use the
five-minute write rate and base context price because the counters combine requests
and omit cache lifetimes. Applying Haiku 5.5's higher rate to an aggregate above
100,000 input tokens would also charge it for many short prompts.

Keep the historical rates for retired models absent from the current table. Unknown
versions retain their family defaults. A missing model, an unrecognised family or
a report without model buckets uses Sonnet 4 rates ($3 input, $15 output, $3.75
write and $0.30 read per million tokens).

Replacing reported API cost with this estimate would lose request-specific pricing.
The Usage page and monthly gate therefore continue to count only the CLI-reported
cost of API-billed usage. The separate estimate is available through the usage API.

## Recorded periods (#831)

Session activity can move an entire lifetime total between months. Instead, a
transactional trigger takes differences after the existing retry and counter
reset logic. The session/time index supports bounded scans per owned session.
The lifetime row controls account transfers and cascades account purges.
Session deletion keeps that row and its last title. The model and project
reflect session settings at recording time, including across model switches.
The first report in each UTC quarter hour gives the row its timestamp. Later
changes for that session with the same billing, source, agent, model, project
and cost reporting flag add their deltas and keep the highest memory reading.
Current time zone offsets are multiples of 15 minutes, so local midnight
still separates rows. A UTC daily rollup would mix local dates, and a row
per report would grow even when only the counters change. The lifetime row
orders writers. Earlier releases could store several matching rows, so we add
to just one and still sum all of them. A unique index would require rewriting
old data during startup.
A period contains what its local dates say. Its rows are chosen by local date, the
same rule that puts them into a day, week or month. Comparing with local midnight
as an instant failed where clocks go back at midnight, as in the Azores: that
midnight comes twice, PostgreSQL takes the later one, and the hour between went to
the day before. A UTC range one day wider on both sides keeps the index in use.
The totals of `/api/usage/summary` with `from` or `to` are exact to 15 minutes,
because a row holds its whole quarter hour. The window starts with the quarter
hour that `from` lies in. A row whose first report is not after `to` counts whole.
Weeks start Monday and split at month boundaries internally so a monthly table
can use the same snapshot. No backfill guesses dates for legacy totals.
The separate monthly enforcement ledger retains its existing budget calendar.
