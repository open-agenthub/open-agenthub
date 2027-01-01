# Handing API-key data to a team-login user

## Decision

An admin hands the data of an owner from API-key or development mode to one chosen OIDC user, in
the admin area (*Users & seats → Hand over data from API-key mode*) or over
`POST /api/admin/handover/preview` and `/apply`. Nothing moves by name equality, and nothing moves
on its own when the install switches to OIDC (#501, follow-up of #492 and `docs/admin-bootstrap.md`).

- **Who.** Admins only. The source must be a single-user owner (`SingleUserOwnerStore`: the
  recorded key owner, `Auth:FormerApiKeyOwner`, `admin`, `dev`). The target must be a user who has
  signed in (a row in `app_users`), matched by exact name, and must not be a single-user owner
  itself. Only under OIDC: in API-key mode there is nobody to hand anything to.
- **Preview, then apply.** The preview counts per kind, lists renames, credentials, the size of
  the stored session data, what stays and which sessions block. It returns a token, protected with
  Data Protection, bound to the admin who previewed, valid 15 minutes, that fixes source, target,
  the credentials choice and the counts. Apply recounts inside the transaction and refuses a
  changed count (409 `preview_stale`), so what is applied is what the admin saw.
  Run only one handover for a source at a time, and preview again after an interruption.
- **Running sessions block** (409 `sessions_running`, and the preview names them). A live pod
  keeps its presigned URLs and archives into the old owner's prefix, which the cleanup removes.
  Scheduled sessions cannot be paused; their CronJobs are suspended for the duration instead.

## What moves and what stays

Moves, in one Postgres transaction together with the audit row (`owner_handovers`): sessions,
projects, skills, MCP servers, webhook triggers, session files, usage history (`usage_monthly`
is merged by month, because the monthly budget gate reads it), messages between sessions, open
secret and permission requests, shares (a share that would point the target at its own data is
dropped; one somebody gave to both names stays once). Rows keyed by session follow the session.
Object keys stored in rows (`session_files.storage_locator`, `session_executions` keys) are
rewritten to the target's prefixes.

Name clashes do not stop the handover: the moved project gets ` (API key)`, a skill or MCP server
`-api-key` (skill names are kebab-case), numbered if that is taken too. The preview lists each.

Stays with the old name: personal API tokens (a bearer secret somebody may still hold; moved, it
would act as the target), the `app_users` row and its seat, roles, a usage limit set for the old
name, the cross-owner message audit. Chat threads of moved sessions end: they belong to the old
name's linked chat account, and a reply from there would act on the target's session. The
target's next question opens a thread in the target's own chat.

### Website sign-ins in the integrated browser

The preview counts sessions with saved website sign-ins separately from other stored objects.
The count for scheduled sessions is separate because their sign-ins are always deleted.
Interactive and autonomous sessions carry sign-ins only with *Also hand over stored credentials*.
Otherwise the new owner signs in again. Keeping an excluded copy at the source would leave it
without a session to manage its lifetime. Source removal therefore uses the same post-commit
cleanup and retry as other session objects.

Preparing the destination uses the existing lock per source owner so two applies cannot prepare
different choices at once. Each attempt replaces the destination sign-in or removes a leftover
copy, even when the source has none. A size comparison cannot determine which sign-in was saved.
A changed count requires another preview. An active browser lease blocks the switch.

Two limits remain, both rare:

- **A request already on its way.** If the database connection that holds the lock is lost while a
  storage request is running, nobody can call that request back. A copy can then arrive at the
  target, or a removal take effect, after another apply has reconciled the destination. The lock is confirmed before each
  further copy or removal of a sign-in, so this concerns one request.
- **A switch that is refused at its commit.** If the switch fails before its commit begins, the hub spends up
  to ten seconds removing the prepared copies. Once the commit has begun it leaves them alone, because the
  outcome may be unknown. If the database then refuses the commit, a prepared copy can stay at the
  target although no session has moved.

Applying again for the same sessions and the same target, after running storage requests have ended,
reconciles the destination with the choice made then. It is a handover, not a cleanup: if the
sessions should not move after all, or have already moved, a storage administrator has to look for
`sessions/<owner-key>/<id>/browser-cookies.json` and remove what does not belong to a session of the
target, or was not meant to be handed over. `<owner-key>` is the target's hashed storage key, not the
user name.

### Stored credentials: a separate opt-in

Provider logins, Claude setup tokens and API keys, Git PATs, connected Git providers, stored secrets, the SSH key and
Git name/e-mail only move when the admin ticks *Also hand over stored credentials*. Unticked is
the default: these are someone's subscription and Git identity, and the admin handing over
sessions does not know that the key holder and the target are the same person. Without the tick
they stay with the old name, and a moved session that needs them starts without them: the CLI
shows its own sign-in, a PAT that is gone is skipped (`GitPatSelection.Apply`), a secret that is
gone is skipped and can be asked for with a secret request.

With the tick these credentials merge into the target's secrets, server-side, secret to secret; no value
reaches the preview, the browser or the log. The target's own always wins: a single slot it has
filled keeps its value, an id it has is left alone, its defaults stay its defaults. Ids are kept,
so moved sessions and projects still point at their credential. The preview says per kind how
many move and how many stay because the target has its own. Values encrypted in Postgres (MCP
and webhook secrets) use fixed Data Protection purposes, not the owner, and move as rows.

## Order, failure and rerun

A Postgres transaction cannot include Kubernetes secrets or object storage, so the order is what
makes a failure safe:

1. Suspend the source's scheduled sessions (the CronJob remembers its own `suspend` in an
   annotation).
2. Record session state and check browser leases. Copy credentials with the tick, then process objects under
   `sessions/<owner hash>/<id>/` and `sessions/<owner name>/<id>/` to the target's prefixes. Page
   by page, an ordinary object whose copy already has the same size is skipped, progress goes to the log
   every 10 s; objects over 5 GiB are copied in parts.
3. Check once more that nothing runs. Then the transaction: close the
   gate for session starts and changes, check that no session is in the middle of one or was
   changed since that note, recount, renames, owner columns, audit
   row `committed`.
4. Rebuild each scheduled session's CronJob for the target (its template mounts the old owner's
   secrets by name), delete the source's prefixes and (with the tick) its credential secrets,
   mark the audit row `completed`.

A failure before 3 restores the schedules and changes no ownership; the source stays intact. A rerun
reconciles website sign-ins and reuses ordinary copies. A failure in 3 rolls back everything, the audit row included. A
failure in 4 leaves the data with the target and the row `committed`; every preview and apply
first finishes such rows, and so does every backend two and ten minutes after its start and then
every 30 minutes, one backend at a time. A second apply after a completed one finds nothing to move.

A session that is being started, paused, edited or deleted when step 3 begins refuses the handover
(409 `sessions_busy`, with a count and the first titles); the same preview applies once it is done. The gate is one
lock that belongs to the transaction, so it lasts exactly until the switch. Starting or changing
any session of the instance waits for that moment, up to ten seconds. Only database statements run behind the closed gate, and none waits longer
than five seconds for a row (409 `data_busy`): 20,000 sessions took about a second on a local server.
**Start no handover until every backend replica runs the new version**, so not during a rolling update: an older one neither looks at the
gate nor notes its starts, and a session it is starting can be handed over in the middle of it. *Rejected: the lifecycle lock of every
moved session.* PostgreSQL keeps them in a table all connections share; with its default settings 5,000 sessions
used most of it and 20,000 failed. *Rejected: waiting for busy sessions*, because a pause can take minutes.
*Rejected: a lock on a connection of its own*, which can be lost while the transaction still commits.

**A session that lost its pod is moved as paused.** It says "running" or "starting", but nobody holds its lock and
nothing runs, so it does not refuse the handover. Moved as it is, the interruption recovery would start it for the new
owner, who has not asked for it.

**A start counts until its outcome is known.** The lifecycle lock ends with its connection or its process, while the
request for the pod or CronJob may still be on its way. So the start is noted on the session's row (`starting_since`)
right before that request and cleared once the API server has said what became of it. Without an answer the
note stops counting after five minutes: the API server gives up on a request after its `--request-timeout`, 60 s
by default. A start that finds the note of an earlier one still counting renews it and does not clear it, because it cannot
know what became of the other; the note then ends five minutes after the latest start. *Rejected: a note per
start*, a table for a case that needs a lost lock or an ended backend. **The API server's `--request-timeout` must be shorter
than these five minutes, and no proxy in front of it may repeat requests**; otherwise a pod can still be admitted after its note stopped counting. An unfinished
run counts as a running session, also before its pod exists.

**What is added meanwhile.** A new session waits at the gate and is then created for the user who asked for it, or
refused as a whole when its project or parent session has moved. A handover that moves anything other than what it
counted is undone (`preview_stale`). Files and messages for a moved session are checked against its owner when they are stored.

**Should a pod of the previous owner turn up nonetheless**, its callback token is no longer valid, because every moved
session gets a new one, and the regular pass removes the pod or replaces the schedule.

*Rejected: asking only whether the lock is still held before the request.* It can be lost right after. *Rejected: a
placeholder pod under the session's name*, which makes a late request fail for certain but blocks the next start until
somebody removes it. *Rejected: only comparing the owner label when a pod is used.* The pod mounts the session's
secret copies by name before anybody uses it.

An answer to a secret request that is being delivered or taken back refuses the handover (409
`answers_in_progress`): it works with the owner it began with. If its backend ended, another one takes it back within a
few minutes. The transaction looks for such answers right after it has moved the sessions: a request stored before is
seen, a later one waits and gets the new owner, and so does an answer that then begins. It does not wait for an answer
that holds its request, because that answer may be waiting for the session. The rule above, no handover until every backend
replica runs the new version, matters here too: an older one begins an answer without comparing the owner.
*Rejected: looking before the sessions move*, which misses a request that is stored and answered in between.
If an answer with a new secret is taken back while step 2 copies the credentials, an unused copy of that secret can stay
in the target's store; no session is granted it. *Rejected: letting the handover go ahead and finishing the answer
for the new owner*: the secret may be stored under the old one.

## Alternatives considered

- **Move by name equality** (the OIDC user called `admin` gets it). That is what happens without
  this feature, and it is the defect: on a provider with self-registration whoever registers the
  name first gets the data (`docs/admin-bootstrap.md`).
- **Rewrite owner columns when the chart switches to OIDC.** Rejected before (`docs/no-oidc-api-key.md`):
  a configuration change cannot know which OIDC user the key holder becomes.
- **Move credentials always, with the sessions.** Simplest for the common case where the key
  holder and the target are one person, but an admin handing over a team's pilot data would hand
  one person's model subscription and Git push rights to another without being asked.
- **Never move credentials.** Safe, but the key holder would have to sign in to every provider
  and re-enter every PAT and secret after the switch, which is exactly the friction this removes.
- **Refuse on name clashes.** Correct but unhelpful: the admin would have to rename things in
  somebody else's data before being allowed to hand it over.
- **Pause running sessions automatically.** A pause interrupts work in progress for a person who
  may not know the handover is happening; the preview names the sessions and the admin decides.

## Tests and proof

`OwnerHandoverPostgresTests` (real Postgres, the real stores' tables): every table, renames,
usage merge, rewritten keys, shares; a failure injected part-way through the switch and at the
audit row leaves every table unchanged (without the transaction both fail); stale counts; rerun;
the credentials opt-in both ways; running sessions; a failed copy; a failed cleanup finished by the
next call; the admin-bound token; source and target checks. `OwnerHandoverCredentialsTests`: the
merge rules per kind. `handover-card.test.js`: the card. `tests/ApiKeyHandoverProof/` runs the real
backend through API-key mode and OIDC with a local issuer, a real kube-apiserver, object storage
and Chromium.
