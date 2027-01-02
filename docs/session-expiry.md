# Sessions that delete themselves

A session can be told to go away on its own: after a fixed time **since it started**, or after a
period **without anyone using it and without its agent working**. The setting lives on the session (web app, `PATCH
/api/sessions/{id}`, `PATCH /api/remote/sessions/{id}`, and the `session_create` tool of all three
MCP servers), the remaining time is visible wherever the session is listed, and a background sweep
in the backend performs the deletion. This file records the decisions and the alternatives each one
rejected.

In short: with "after last activity", a session is not deleted while its agent works, and an approval that waits
in the web app or a chat counts as work until it is decided or runs out. When the agent asks a question or
finishes, the time starts to run. With "after start" it is deleted at that time, also in the middle of its work.

## The problem

Sessions accumulate. A session created by an API caller for a one-off task, a child spawned by
another agent, an interactive session somebody opened and forgot — each keeps its database row, its
secrets, its MCP registration and, while it runs, a pod. Nothing cleaned them up except a person
clicking delete, and the people who create the most sessions (automations, orchestrating agents)
are exactly the ones that never come back to do that.

## What a session knows

Four columns on `sessions`, appended at the end of the select list like every column before them
(the store maps by ordinal, and a column inserted in the middle would silently shift every field
behind it):

| Column | Meaning |
|---|---|
| `auto_delete_after_seconds INT` | null = never. 300 s minimum, 365 days maximum. |
| `auto_delete_from TEXT` | `start` or `lastActivity`. The point the countdown is measured from. |
| `last_activity_at TIMESTAMPTZ` | When a person or a caller last did something with the session. Null for rows older than the column, which read as `created_at`. |
| `agent_working_at TIMESTAMPTZ` | When the pod last reported that its agent works. Null until the first report. |

`SessionInfo` reports the setting, the last activity (the later of the two timestamps) plus the derived `expiresAt`, so a client never has to repeat the
arithmetic and the two MCP allowlists only had to name the fields.

### Why `updated_at` could not be "last activity"

`updated_at` already existed and looked like the obvious choice. It is bumped by every write to the
row, and the session pod writes the row every 30 seconds: the scrollback upload lands in
`SetScrollbackAsync`, the transcript upload in `SetTranscriptAsync`. A running session therefore
never goes idle by that clock, and "delete after 2 hours without use" would have meant "delete only
once the pod is gone". A separate timestamp with a separate, explicit set of writers was the only way
to make "use" mean what a person expects.

### What counts as use

`ISessionStore.TouchActivityAsync(id)` sets `last_activity_at` and **nothing else** — in particular
not `updated_at`, so the touch cannot be mistaken for an edit by anything that watches that column.
It is called from:

- session creation (the row is inserted with the timestamp) and resume;
- a terminal or chat attach from the web app, and — throttled to once a minute per socket — every
  frame the browser sends into the session afterwards, so a person typing for an hour keeps the
  session alive without one write per keystroke;
- replies relayed from Telegram, Signal and Slack (`AgentTerminal.SendInputAsync` callers);
- `POST /api/remote/sessions/{id}/messages`;
- the start and the end of a turn, and a question the agent asks;
- a message from another agent;
- an answered decision, approval or secret request, a refusal included. One that ran out does not count;
- the pod's own status transitions (`UpdateStatusAsync` sets the timestamp in the same statement),
  so a session that just finished its task is not deleted a minute later by a short idle window.

Deliberately **not** counted: the scrollback and transcript uploads. They are the pod talking to the
backend, not anyone talking to the session, and counting them would recreate the `updated_at`
problem under a new name.

### An agent at work

A session set to 12 hours whose agent worked alone for longer used to be deleted in the middle of its
work, conversation and files included (#916). Now the pod reports every 30 seconds while the agent works
(`POST /internal/sessions/{id}/agent-state`), and once more when it stops, because it finished or because it
waits for a person. The hub writes the time of arrival to `agent_working_at`. The countdown runs from the later of
this and `last_activity_at` (`SessionActivity`, once in C# and once in SQL, side by side).

- **Repeated, not one report at each end of a turn.** One lost report would then delete a working session, or keep
  an idle one for ever. A pod that is gone stops reporting, and its session goes when the time is up.
  A lost report or two shorten nothing that matters: the smallest setting is 5 minutes.
- **The end of the work is repeated until the hub takes it,** every 30 seconds for up to 24 hours. If the agent asks
  while the hub is away, the hub otherwise counts from the last report before the outage, and deletes the session
  with a question nobody could see. The time of arrival counts, so a late report only keeps the session longer.
  Repeating less often after a while was rejected: the report has to arrive within the two minutes in which the
  sweep waits after an outage. After 24 hours without a hub the pod gives up. It stops at once if the hub refuses it (the pod was replaced, or the hub is an older version).
- **An idle agent reports nothing.** Most sessions are idle most of the time, and silence says the same.
- **Working is what the Workspace shows.** For Claude Code, Codex and OpenCode that is from the prompt to the end of
  the turn, so a tool that runs for hours without a word counts. OpenClaw and Cursor have no turn hooks. For
  them any output of the last 30 seconds counts. OpenClaw 2026.7.1-2 redraws its "running" line for the whole turn, also
  while the model is silent, and prints nothing at all when idle. Cursor was not measured, because it needs an
  account. Its output counts as work all the same: a session kept too long is the smaller mistake. An unattended run works until it exits.
- **Waiting for a person is not working.** The countdown starts with the question. An answer
  within the set time starts it again. An approval that Claude Code or Codex requests from the hub is the exception:
  the CLI is in the middle of a tool call, so it counts as working until the request is decided or runs out.
- **24 hours without progress end it.** Then the turn hangs, and it must not keep its session for ever.
  Progress is a turn event, a transcript that grew, or for Codex a screen that changed apart from
  its timer. A CLI's spinner is not, or no turn would ever hang. OpenClaw and Cursor offer nothing
  but their output, so for them the limit does not work.
- **A report writes this one column.** Not `updated_at`, not through the upsert, and not
  `last_agent_activity_at`, from which a resume decides whether the saved conversation is too old.
- **"Since it started" deletes a working session too.** That setting is a fixed end, for example for a task
  that must not run longer.
- **A paused session has no agent.** Its countdown runs on.
- **After an outage the sweep waits two minutes.** While the hub was away, no pod could report. The last report of a
  working agent is then as old as the outage. The wait starts again if the database fails or the
  process stands still. Not covered: a hub that runs but that the pods cannot reach, for longer than the time set.

Pods started before this version do not report. For them the start and the end of each turn count, so a single turn longer
than the time set still ends in a deletion. Resuming the session or updating its runtime image gives it a pod that reports.

*Rejected: asking the pod right before the delete.* It would need no reports. But a pod that cannot be
reached for a moment would lose its session or keep it for ever, and the countdown people see would be wrong all along.
*Rejected: counting a changed transcript.* It misses exactly the long silent tool call.

`UpsertAsync` keeps the stored `last_activity_at` on conflict (`COALESCE(existing, new)`). The edit
dialog reads a record, changes a field and writes the whole record back; between the read and the
write a touch may have landed, and an upsert that copied the record's stale timestamp would undo it.
The same reasoning already protected `credential_id` from the pod's writeback.

## The sweep

`SessionExpirySweepService` runs every 60 seconds, like `SessionFileSweepService`, with a
`SweepOnceAsync` that tests call directly. Each pass asks the store for due sessions across **all
owners** — the first query on `sessions` that is not scoped to one owner, which is why it is a
dedicated method (`ListExpiredAsync`) with its own `WHERE` rather than a filter on `ListAsync`:

```sql
WHERE auto_delete_after_seconds IS NOT NULL
  AND (CASE auto_delete_from WHEN 'start' THEN created_at
       ELSE GREATEST(COALESCE(last_activity_at, created_at), agent_working_at) END)
      + auto_delete_after_seconds * interval '1 second' < @now
```

For each hit the service:

1. takes `pg_try_advisory_lock` on the session id (a different key space than the browser lock,
   which uses the blocking `pg_advisory_lock` on the same id text);
2. re-reads the row and re-checks the deadline, once more right before the deletion — a touch, a report
   or an edit may have arrived since the listing. One that arrives after this last check is too late: that
   moment is the deadline;
3. calls `ISessionService.DeleteSessionAsync(owner, id)`, the same path the delete button uses, so
   files, browser, network policies, pod, CronJob, secrets, MCP registrations and the row all go
   together;
4. raises the notifier event `session-expired`, which the chat integrations post into an existing
   thread the way they post `finished`.

A failure on one session is logged and the loop moves on; the row is still there, so the next pass
retries. The lock is what makes several backend replicas safe: both would list the same session, only
one deletes it, the other skips and finds nothing on re-read.

### The alternative: let Kubernetes do it

`ttlSecondsAfterFinished` on Jobs and `activeDeadlineSeconds` on pods both exist, and a
`CronJob` could sweep. All three were rejected for the same reason: Kubernetes knows about the pod,
not about the session. It cannot see `last_activity_at`, so "since last use" is impossible; it
cannot delete the database row, the S3-independent secrets or the MCP registrations, so a session
whose pod was reaped would still appear in the list as a stale ghost — the exact state the feature is
meant to end. The deletion has to run where the record lives.

## Validation

- `autoDeleteAfterSeconds`: 300 to 31 536 000. Below five minutes the 60-second sweep and the
  throttled touch make the deadline meaningless; above a year it is "never" written as a number.
- `autoDeleteFrom`: `start` or `lastActivity`, case-insensitive; omitted means `lastActivity` —
  except on a **scheduled** session, where it means `start`, because a CronJob is never attached to
  and would otherwise be deleted on its first idle interval. Asking explicitly for `lastActivity` on
  a scheduled session is a `400`, not a silent correction, so an API caller learns the rule.
- On `PATCH`: `null` leaves a field alone, `autoDeleteAfterSeconds: 0` switches the feature off and
  clears the basis with it. The fields are not runtime fields: they change nothing in the pod, so a
  scheduled session may change them without recreating its CronJob — the same reasoning that lets
  `autoApprove` through the scheduled-session guard.
- Duplicating a session copies the **setting** but not the timestamps: the copy's countdown starts
  from its own creation. The duplicate dialog shows the card prefilled and always sends the fields,
  so a setting cleared there is dropped rather than copied back in.

## Durations on the MCP tools

The REST API takes seconds, because that is what the row stores and a number needs no parser. An
MCP caller is a language model composing a tool call, and "12h" is what it will write; a wrong
unit conversion there is a session deleted twelve *minutes* later. So the tools take
`autoDeleteAfter` as text — `90m`, `12h`, `3d`, or `300s` — and each server converts it before the
HTTP call: `SessionExpiry.ParseDuration` on the remote MCP server, `expiry.mjs` in the stdio and
in-pod servers. The three parsers accept exactly the same grammar and are tested against the same
table of inputs; an unrecognised string is reported as an error rather than ignored, for the same
reason malformed `repos` JSON is.

## What the web app shows

A card "Auto-delete" in the New, Edit and Duplicate dialogs: a switch, a number with a unit (hours or
days) and the basis. The deadline has one wording everywhere, "Deletes in 2 d 23 h (3 days after the last
activity)": in the row's tooltip, the session's menu, All sessions and the edit dialog.

The sidebar gives it a line, "Deletes in 5 h", only when less than a quarter of the set time and less than
24 hours are left. It used to stand there always, as an hourglass and a number. Counted from the last
activity the countdown starts over with every use, so a session in use showed almost its full time for
good, and nobody knew what the number meant (#913). A fixed limit alone, such as the last hour or the
last day, was rejected: a day is the whole life of a session set to 12 hours, and an hour is too late for
one that was meant to stay for three months.

The line follows the clock and the list poll that already runs, so it comes and goes without a reload. A
deleted session disappears the same way; no extra push was needed.

**The clock is the hub's.** The countdown compares a time of the hub with now, and a computer's clock can be
wrong: 20 minutes slow, it promised half an hour to a session with ten minutes left and gave no warning
(#925). The page takes the difference from the `Date` header of the session list's answer, which is loaded
anyway. A separate request for the time was rejected as one more poll that says nothing else, and seconds
left instead of `expiresAt` because they age while the list is not loaded. Neither the browser nor
a proxy may keep that answer (`no-store`), and an `Age` header is added to `Date`. An old `Date` without
`Age` cannot be told from a wrong clock, and a proxy that sets its own `Date` must have the right time.
Between two answers the page counts on with whichever of the computer's clocks moved more: one ignores
that somebody set the time back, the other goes on during sleep.

**People a session is shared with by name see the deadline, and cannot change it.** Without it the session
vanished from their list without a word. A share link does not tell it: whoever holds the link would learn
when the owner last worked.
