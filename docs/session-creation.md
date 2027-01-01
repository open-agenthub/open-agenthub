# Creating a session once

Starting a session creates cluster resources and can cost money. The page that asks for it can lose the answer: the
connection breaks, a proxy gives up, the hub restarts. It then knew neither whether an agent was working nor whether
pressing Start again would start a second one (#946).

## One start, one key

- The page chooses a UUID for each start and sends it as `Idempotency-Key` with `POST /api/sessions`.
- The hub stores the key in `session_creations`, in the transaction that adds the session's row. There is a session for a
  key or no trace of it. Adding never overwrites: of two requests at once, on two hubs as well, the second gets the
  session of the first.
- `GET /api/sessions/created/{key}` answers with the session, 404 when there is none (yet), 503 `creation_unsettled` for a
  routine whose schedule the cluster has not confirmed. It only reads.
- `POST /api/sessions/created/{key}` completes such a routine, for a page that has only its key left.

| Repeated with the same key | Answer |
|---|---|
| Same content | The session that exists. Nothing is started again. |
| Other content | 409 `creation_changed`. The existing session stays as it is. |
| The session was deleted or handed over | 410 `creation_deleted`. It is never created again. |
| The first request failed and its session was taken back | Tried again. |
| A routine without a confirmed schedule | The same routine is completed. 503 `creation_unsettled` while that does not work. |

The key counts only together with its owner. The primary key is `(owner, key)` and every statement names both, so a key
somebody else used, by chance or on purpose, neither finds nor blocks nor changes anything of theirs.

From the moment the row is stored, the start no longer depends on the sender's connection. It has two minutes, and 20
seconds once the hub itself stops, so that a session does not stay at "starting" with nobody working on it.

**A key is remembered for 7 days.** Older ones are removed with the owner's next start, except those whose session exists and
is not settled yet. The page drops its own after the same time. A repetition after that is a new start and can create a
second session. A page asks again within seconds,
or after a reload of its tab, so a week is far more than it needs. Requests without a key work as before.

### Rejected

- **An id derived from the request**: two equal tasks started on purpose would become one, and an id that can be
  computed lets others ask whether it exists.
- **The key as the session's id**: the sender would choose an id that appears in cluster names and links, and could
  meet another owner's row.
- **A column on `sessions`**: it goes away with the session, and a late repetition would create the deleted session again.
- **Insert or update**: a repetition would write over a session that is already working.

## The key goes only together with the session

A session without a pod stays, says why, and can be resumed. A routine cannot: without its CronJob it never runs. Its
creation used to end with an error and forget the key while the session stayed, so the next try made a second routine.

- **The answer was lost**: the hub looks for the CronJob. It carries the attempt that asked for it, like a pod.
- **The cluster refused the first request** (400, 403, 404, 409, 422, 429), or the creation broke off before the cluster was
  asked: nothing can arrive any more. The session is deleted, and only once its row is gone the key. The answer is 422
  `creation_failed`.
- **Anything else is open.** The request may still be carried out. Session and key stay, the routine says that its schedule
  is not confirmed, and the answer is 503 `creation_unsettled`. Repeating the request completes that routine, and so does
  the key alone. The CronJob is named after the session, so the cluster keeps one even if the first request arrives late.
  `starting_since` on the row says whether a request is open ([handover](apikey-handover.md)).
- **Completing checks the rights again**, like a first start ([Routines without a schedule](missing-schedules.md)). A missing login or a
  lost right keeps routine and key, and the 503 says the reason.
- **Only the first request decides to take a session back.** It knows that nobody was told of the session yet. A refused
  repetition does not know what existed meanwhile, so it answers 503 and removes nothing. It only finishes a withdrawal
  that the first request began and could not end.
- **Once confirmed, always confirmed.** `session_creations.state` goes from `open` to `confirmed` or to `withdrawn`, and both
  are final. It is confirmed before anybody is told that the start worked, in one statement with taking the doubt off the
  session. From then on the key only leads to the session. A CronJob that is missing later was removed later, and a
  repeated start is no request to bring it back. Of two hubs, the row's lock lets only one of the two changes happen. A
  row without a state counts as confirmed.

### Transitions of a key

Every change names the key **and the session it was made for**. A hub can stand still for any time between reading the key
and changing it, and the key can belong to a newer session by then. A change that finds no row is never an outcome: the
hub reads the key again and answers with what it says now.
One case does not read it again: when the project or the parent turns out to belong to somebody else, the hub removes the
session it has just stored and answers with that refusal, whatever became of the key. A newer session is not touched, because
the change names the old one.

| From | To | When | Statement and what guards it |
|---|---|---|---|
| no key | `open` | A start stores its session | `INSERT … ON CONFLICT DO NOTHING` in `WriteAsync`, in the session's transaction; primary key `(owner, key)` |
| `open` | `confirmed` | Somebody has seen the start work | `ConfirmCreationAsync`: `session_id = @id AND state <> 'withdrawn'` |
| `open` | `withdrawn` | The first request knows that nothing was started | `WithdrawCreationAsync`: `session_id = @id AND state <> 'confirmed'` |
| `open` | `confirmed` | The owner had a missing schedule created again | `ConfirmCreationOfAsync`: by the session itself, `state <> 'withdrawn'`, under its lock; refused before while `withdrawn` |
| `withdrawn` | no key | The session's row is gone | `ForgetCreationAsync`: `session_id = @id AND state <> 'confirmed'` and no such session |
| no key | `open`, newer session ("replaced") | The same request again after a withdrawal | the `INSERT` above; changes meant for the old session no longer match |
| `confirmed` | `confirmed`, session gone | The session was deleted | no change to the key, so the answer is 410 and nothing is created again |
| `confirmed`, or any without a session | no key | After 7 days, with the owner's next start | `DELETE` in `WriteAsync`: `state = 'confirmed' OR NOT EXISTS (session)` |
| any | no key | The owner's account is deleted | `AccountPurgeStore` |

There is no way from `confirmed` or `withdrawn` to another state of the same session. Before a withdrawal is finished, and
before an unconfirmed routine is completed, the hub takes the session's lock and then reads the key again. A CronJob that
is still created for a session that is gone is deleted right away by the request that created it.

A hub that ends after storing a routine and before asking the cluster leaves it without a schedule. Repeating the request
completes it, and so does the key alone unless API sources came with the task and are not stored yet. Without the key the
list says that the schedule is missing and offers to create it ([Routines without a schedule](missing-schedules.md)).

Rejected:

- **Deciding by `starting_since` alone whether a session may be taken back**: it tells whether a request is open, not whether
  one ever succeeded. A repetition deleted a working routine whose CronJob somebody had removed.
- **Deleting the session after an open request**: the CronJob could appear afterwards and start agents nobody sees.
- **Answering with the session although its schedule is missing**: the page would open a routine that never runs.
- **Completing it only when the request is repeated**: after a reload the page has the key but not the task any more.
- **Completing or confirming on `GET`**: whoever only looks would change something. `GET` answers 503 until a request that
  may write has confirmed the routine, also when its CronJob is there already.
- **A background job that completes routines**: nobody would be told, and the person may have deleted it on purpose by then.

## Cancel in the web app

- **Before the session request leaves** Cancel stops the start. The check runs right before sending, because renewing
  the login can take a while. A project that was already created stays, and a message says so.
- **After that** the page stays open, says that it is too late, and offers to open the session once it exists.
- **Without an answer** the page asks for the key for about 15 seconds. When it still finds nothing it says that it does not
  know, keeps the key, and the next press repeats the same start. Only an answer of the hub about this request uses the key
  up: a session, or a refusal (4xx). Half a 200, a 5xx, a 408, a 429 and an expired login do not, also while asking. If the
  form was changed meanwhile and the first start had arrived, the page says so and starts nothing else until the button is
  pressed again.
- **After a reload** the page asks for the starts that were open. It opens the session, unless the person has gone to another
  page meanwhile. Otherwise it says that it is not known yet, and asks again after the next reload and when the page is
  looked at again. It never says that nothing was started: the hub sets no limit for how late a request may arrive.
  The next start uses the same key. If the request was only slow, the hub then answers with its session or says that the
  task differs, so nothing starts twice.

The open keys are in `sessionStorage`, written right before the request leaves, under the name of the signed-in person. Only
the key, the time and whether it is a routine are stored. Rejected: storing the task as well, which can be private and would
outlive the page; `localStorage`, where another tab would report a start that is not its own.

Rejected: aborting the request, or deleting the session after a late Cancel. The request may have arrived, and the agent
may already have done something the person wants to see. Also rejected: sending the request again without being asked.
A hub from before the key ignores it, and during an update that would start a second session. For the same reason a press
of the button after "not known" can still start a second one while such a hub answers.

## Files for the first turn

A single interactive or autonomous start with files uses `POST /api/sessions/with-files`.
The ordered names, media types and sizes participate in the owner's creation key.
The request has no file contents. A separate route lets a previous hub refuse
the request before creating anything. The ordinary route and its request hash
are unchanged. Scheduled runs and webhooks need inputs with a different lifetime.

The manifest lives on the session. A pod with a pending manifest checks the
managed runtime for the file support module before the entrypoint runs. This
also covers custom images into which the runtime is copied. The file service
starts while the provider waits. Sessions without a manifest have neither
the extra init container nor a callback on their start path.

The owner sends each file to its numbered place. The upload uses the Files
service for quota, type and content checks, storage and completion. A short
row lock chooses one upload per place across replicas. The lock is released
before streaming. Progress renews the reservation, so an interrupted upload
can be retried after a minute. A late uploader that loses its place deletes
only its own file. If the commit outcome is unknown the file is retained,
since deleting it could remove the winning upload. A completed place is visible on the next read.
A repeated start looks up the same session and the same places.

Once all files arrive, the runtime materializes them before presenting the
first prompt. An owner may instead confirm a specific revision with files
missing. Their names are included in the prompt as missing. A replaced pod
may need a new copy of a local file. A failed read leaves the provider
waiting. The runtime confirms the revision against its launch ID and session
token. The same launch may repeat a confirmation if the answer was lost.
The deadline still applies while the runtime polls. If a repeat
read finds a file missing, the owner can supply it again or explicitly skip
it. A temporary maintenance pause suspends polling until the pod is released.

The sweep never treats an absent work report alone as proof that a live
pod is waiting. The owner might be signing in, or reports might be delayed.
After the hard limit, a runtime still polling returns its unused release
for the same revision and launch. The sweep can then collect that pod.
A missing pod alone cannot establish that delivery failed. The session
may have finished or the owner may have paused it during sign-in. A release
without a delivery report gets a fresh 30 minutes on resume.

A start waits 30 minutes from creation. An upload in progress can finish
after that deadline. The hard limit including delivery is 60 minutes.
The hub records expiry before removing the pod so a later callback cannot
start the task and another hub can finish the cleanup.

A confirmation only covers the current launch. The runtime reports prompt
delivery on terminal launch or after writing to the chat pipe. For a shell
wrapper it waits for a working report, which can include sign-in activity.
The hub records this once for the matching launch and callback token.

With saved state and a recorded start, the driver follows its normal resume
rules. Interactive sessions continue their conversation. Autonomous commands
still get the original task. Without saved state a fresh conversation needs
the files again, even if a previous launch already ran. A missing file
returns the owner to the choice to retry or start without it. Without a
recorded start, even a pod that restored state prepares the files first.
If the process takes the prompt and dies before its report reaches the hub,
a resume can repeat the first task.

The runtime retries a read twice at five-second intervals. A paused start keeps its original deadline. A transfer keeps
the manifest and the new owner controls it. Copying, conversion and provider
changes must wait. Auto-delete still applies. Messages between agents stay
in the inbox, and chat replies must be sent again when the task has started.

Finish updating all hub replicas before starting or resuming tasks with
attachments, because an older replica can resume a task without its files.

### Recovery in the browser

The new-task draft keeps local File objects while the person visits other
pages. Start binds those files to the same creation key the hub uses. The
browser stores the bytes in IndexedDB by signed-in account and key, never
in the session list or in the creation request. Until that key is resolved
a second selection cannot replace its original bytes. After a reload the
browser looks up the session for that key before uploading any missing
slots. A retry never needs a second session. Once the owner explicitly
chooses a replacement for a known slot, the browser updates that slot before
sending it. A name and size cannot distinguish two files on retry. Clearing
the old slot and saving the replacement in one transaction would restore
the old bytes if the write failed. The browser commits the empty slot first
so a reload asks for that file again and keeps the others. A separate marker
in local storage, falling back to session storage, covers a failed invalidation.
If the browser refuses all three writes, only this open tab remembers the
choice. Closing it can make the original eligible again. Where
there is no local draft, the owner must select the file again after a failure.

The upload countdown and reservations follow the hub clock. A regular list
refresh checks a reservation again after it expires. An explicit Retry asks
the hub directly because the browser clock can be wrong. A sign-out invalidates
pending saves before deleting the account’s keys. Separating a lookup and an
insert would let a late write recreate a file after sign-out.

The application owns the upload so switching pages does not interrupt it.
Tabs with Web Locks take turns reading the remaining slots and uploading.
The hub also reserves each slot so that two tabs cannot store it twice.
A filtered list or an older replica can omit the waiting state, so a list
change alone cannot justify deleting the browser copy. The browser checks
for delivery at the file endpoint or a retired creation key. If that check
is inconclusive it keeps the key and checks on later list refreshes with
increasing delays of up to five minutes. Confirmation,
sign-out or a day of age removes the local copy. When
the browser is closed, cleanup runs on the next visit. Without local storage
the current tab retains the files and asks the person to keep it open.
Using session storage for the bytes would exceed the browser quota even for
a single large attachment. Uploading while editing would leave files on
the server for tasks the person never started.

### Alternatives considered

Sending the prompt after a normal start leaves a window where the agent can
begin work without its inputs. Uploading before creating the session would
require another storage area, access checks and expiry policy. Checking
version numbers would exclude images pinned by digest and would accept
incorrectly labelled images.
