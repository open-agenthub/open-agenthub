# How a session reaches Slack, Telegram and Signal

## The one event that matters

All three relays open a session's thread (Slack) or binding (Telegram, Signal) on exactly one
occasion: a `"question"` event. `"finished"` and `"failed"` are posted *into* an existing
thread and dropped when there is none, and so is an account that needs a person
(`docs/account-limits.md`, "What a chat says"); a reply from chat is routed by thread, so without one
it finds no session. The backend is provider-neutral about this — `InternalController.Notify`
fans the event out for any session that authenticates with its callback token.

What happens to a session's binding when the session is deleted is in
`docs/chat-deleted-sessions.md`.

The event itself, however, comes from one place only: an agent hook inside the session pod
posting to `/internal/sessions/{id}/notify`. Until 0.12.0 the only such hook was Claude's
`Notification` hook. Codex, Cursor and OpenClaw sessions therefore never appeared in chat at
all — not even their "finished", because no thread existed to post it into. The design intent
("Codex uses lifecycle events available from its runtime-owned hooks to report that an
interactive turn stopped") was written down in the Codex design spec and never built.

## What fires, per runtime

| Runtime | Hook | Moment | Message |
|---|---|---|---|
| Claude | `Notification` (`claude/hooks/notify-hook.sh`) | the CLI's own "waiting for input" notification, after idle | last assistant text from the transcript; after the skill reminder the answer before it |
| Codex | managed `Stop` (`codex/turn-notify-hook.js` → `common/turn-notify-hook.mjs`) | end of every turn but the skill reminder's | `last_assistant_message`, else the rollout's last assistant text |
| Cursor | `hooks.json` `stop` (`common/turn-notify-hook.mjs`) | end of every turn but the skill reminder's | generic — the stop payload carries no text |
| OpenClaw | none | — | **not relayed** |
| OpenCode | `event` hook of the managed policy plugin (`opencode/turn-notify.mjs`) | `session.idle` of a top-level session | the turn's assistant text, read through the plugin's own client |

OpenClaw has no per-turn hook of any kind (its approvals cannot reach the relay either, see
`CLAUDE.md`). An OpenClaw session is reachable through the web terminal only; the README's
chat section says so rather than promising otherwise.

### OpenCode: an event, not a hook command

OpenCode runs no hook commands. Its plugins receive the server's events, and `session.idle`
fires once a session has finished its turn, so the relay lives in the same plugin that gates
tool calls — registered in the read-only managed config, where the agent cannot drop it. The
plugin's own SDK client reads the session's messages for the text; the alternative, parsing
OpenCode's storage from disk, would tie the relay to a layout that is not an interface.

Two idles are not the user's turn ending and are skipped: a session with a `parentID` is a
subagent the `task` tool started (its idle is a step inside the parent's turn), and a turn
interrupted from the keyboard. The second is not what the error name suggests. On 1.18.35,
Escape fires `session.idle` before the abort is stored, so the last answer then has neither
`MessageAbortedError` nor `time.completed`. Checking for the error alone let every Escape post
a "waiting for your reply" question (#198). An answer without a completion time and without an
error therefore counts as stopped. A failed turn has an error of another name, and it is still
relayed: the agent waits after it, and the owner should hear of it.

Verified against the pinned 1.18.35 with a mock model and a mock hub: an interactive `run`
posts one question with the final text; a turn that ran a `task` subagent posts one question,
for the parent, not two; `autonomous` posts none. The TUI was later driven in a real PTY through
`common/server.js` (#198): a completed turn posts its text, a turn stopped with Escape posts
nothing, and a turn the model failed with HTTP 400 posts the generic question.

### Why Stop, and which turn belongs to the skill reminder

Codex has no "idle" notification. The end of a turn is the only lifecycle moment a managed hook sees,
so it is the moment the relay learns about. The skill reminder runs on the same Stop and may continue
the turn once. The agent's last text is then its reply to the reminder, and a person who waits for an
answer has no use for "nothing new" (#1090).

The reminder hook therefore leaves a note when it asks (`common/reminder-turn.js`): the conversation,
the turn, the length of the transcript and the answer given until then. A later end of that turn is the
reminder's only if the transcript holds no other input since and already contains the text that is
judged. Then

- Codex and Cursor send nothing more, because their first Stop already sent the answer;
- Claude's idle notice, a minute later, carries the answer instead of the last text;
- an unattended run that succeeded reports the answer as `summary` with its final status, and the
  "done" notice uses it instead of the last transcript entry.

When something else was asked or answered in the same turn, that is sent. Claude has only its idle notice
for both texts, so it sends the earlier answer beside the new one (`earlier`) and the hub joins them. The
joined text fits one message of every chat. Only the earlier answer is shortened, because the later one
is what the person has not seen.

The hooks send an answer whole, and long answers are shortened in the hub, to 12,000 characters. Above
256 KB the hook sends a sentence that points to the session instead. An older hub does not shorten, so
update the hub first.

A question mark at the end of the reply, or the CLI's report of a failed model call, also sends it. This
only ever adds a message. Codex runs no Stop hook after a failed call, so there is nothing to send from.

What we rejected:

- *`stop_hook_active` or `loop_count` alone.* They are set for every continued turn. Skipping on them kept
  answers to a person who wrote meanwhile, and to another agent, out of the chats.
- *The wording of the reply.* It differs by model and language, and a wrong match loses an answer.
- *A note written by every hook that continues a turn.* The hooks of one Stop run side by side, so one
  cannot rely on what another writes at the same moment. Claude also takes a prompt or a priority message
  into a running turn without a hook that says so at that point. The transcript has all of them.
- *No reminder in unattended runs.* Nobody is there to ask the agent afterwards.

The earlier answer takes the place of a text only when the reminder itself was found in the transcript.
Otherwise it goes beside it. Every doubt ends in "send": no note, another turn or conversation, a transcript that is missing, shorter
than before or behind. The kinds of rows that carry no input are listed by name, as real transcripts have
them, and every other kind counts as input. The note holds the answer unmasked. It is written with mode
0600 beside its final name and renamed, no link is followed, and it is removed when it was used and at the
next prompt. It lies in `TMPDIR`, outside the state directory a pause saves.

A message that came from chat gets its answer as a short "done" notice and counts as answered from then
on, so that a late idle notice cannot post a second time. A text given later in the same turn is no such
repeat (#1105). An addition belongs to the turn it was made in: the hooks mark it `continued` and name the
turn by a hash, and the hub adds it only to the notice of that turn, once. It joins the notice while that
still waits for its three seconds, and is a notice of its own afterwards. While a notice waits, one of another
turn joins it too: either can be the answer a person waits for. Treating it like any other notice
dropped a question after "done", and before it replaced the answer. We did not reopen the message for
every idle notice, because the plain ones repeat what was sent.

### A message that waits while a turn is running (#1121)

Codex takes a message that arrives during a turn into that turn. Claude Code runs it as the next one when
the last answer is already being written. The end of the first turn then counted as the answer to the
message, and the real answer was missing in the chat.

No hook says that a waiting prompt starts, and the prompt hook names the turn that is running. The transcript
has the queue, so the `Stop` hook reads it and reports the prompts that still wait
(`common/waiting-prompts.js`), at most ten, each as a hash keyed with the session's callback token. The hub
keeps the same key of what it typed (`ChatPromptKey`) in the row of the message, and only as long as nobody
has answered. An end of a turn with only waiting messages open changes nothing. With an earlier message open
too, it answers that one, and the others stay open.

Claude queues a prompt that starts with a slash without its text, and every message with a file starts with
the path of the file. The hub marks such a message. The hook reports that a prompt without a text waits, and
which of them started in this turn, so that a `/compact` typed in the web does not hold back the answer to a picture.

An answer that waits to be sent goes out although the person writes again. Before, the new message dropped
it. A prompt from the web still drops it: the person is in the session and sees the answer there, and a row
that stayed would keep the web turn's own message from the chat.

- *Rejected: a mark that some prompt waits.* When a message from chat is running and somebody types a prompt in
  the web behind it, the mark holds back the right answer.
- *Rejected: counting the rows of the queue.* A `dequeue` names no prompt, and Claude takes a person's prompt
  before the end of a background command that came earlier. A prompt has started when its text follows.

A text the CLI changed, an unreadable transcript or an older runtime means "nothing waits", as before. Only
Claude Code reports this. OpenCode 1.18.35 needs no report: it answers a waiting message before it is idle,
so the one end it reports carries that answer. Cursor is not measured.

An older runtime sends neither field and behaves as before. An older hub ignores both: it gets the answer
in `message` for a plain reminder turn, and only the later text when something else was answered.

### Interactive only

In exec/autonomous/scheduled mode the end of the turn is the end of the process; the
session-agent then posts `Succeeded`, which the relays carry as "finished". A "question" there
would open a thread for an answer nobody can give — and `AgentTerminal.SendInputAsync` would
type the reply into a process that has already exited. The hook reads `AGENTHUB_MODE` and
stays silent unless it is `interactive` (unset counts as interactive, as it does for the
driver and the policy hook).

### The title-generation thread

After the first answer the Codex TUI generates a task title in a sub-session of its own: a new
`session_id`, `transcript_path: null`, `permission_mode: "bypassPermissions"`, and a Stop
event of its own carrying the title as `last_assistant_message`. Relayed, that is a second
"question" in chat reading "Answer the branch question". The hook treats a Codex Stop
without a `transcript_path` as such a helper thread. A missing rollout *file* behind a given
path is a different case and still counts as the user's turn.

## What was verified, and how

Against the pinned CLI (`CODEX_VERSION` in `codex/Dockerfile`, 0.160.0 at the time) in the
runtime image, driven against a fake `/v1/responses` endpoint the way
`fixtures/codex-policy-hook-smoke.js` does:

- **Stop payload, exec mode**: `{session_id, turn_id, transcript_path, cwd,
  hook_event_name: "Stop", model, permission_mode, stop_hook_active, last_assistant_message}`.
  Two `[[hooks.Stop.hooks]]` entries under `managed_dir` both run; the hook process inherits
  `AGENTHUB_*` from the CLI's environment.
- **Stop payload, TUI**: same fields for the user's thread, plus the title-generation thread
  described above. Verified with the TUI under `node-pty` inside the image.
- **The rollout file** (`$CODEX_HOME/sessions/…/rollout-*.jsonl`) carries assistant text as
  `{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":…}]}}`;
  that is the fallback the hook reads when `last_assistant_message` is absent.
- **`AgentTerminal.SendInputAsync` reaches the Codex TUI.** The pattern (text, 300 ms pause,
  `\r` as its own write) submitted the prompt: the model request arrived ~370 ms after the
  text was written and contained it verbatim. The pause exists for Claude's paste detection;
  Codex's TUI accepts the same sequence, so one implementation serves both.
- **`fixtures/codex-turn-notify-smoke.js`** pins the exec-mode half of this
  (interactive posts once with the answer and the token; autonomous posts nothing) and runs
  from `codex-container-smoke.ps1`, so a CLI bump that renames `last_assistant_message`,
  stops delivering Stop to managed hooks, or stops passing the environment through fails the
  nightly job rather than going quiet in production.

The turn the skill reminder adds was measured with Claude Code 2.1.358 and the Codex 0.180.0 TUI through the
real backend to stand-ins of Telegram and Slack (`tests/ReminderTurnProof`).

Not verified: Cursor's stop hook end to end, not run with a real account. Its CLI needs a login; the hook's
Cursor branch is covered by the payload shape in Cursor's hook documentation
(`conversation_id`, `generation_id`, `status`, `loop_count`, nullable `transcript_path`) and
by unit tests only.

### Which session a plain message goes to (#398)

A topic message goes to the topic's session, a reply to the replied-to message's session; a
plain message goes to the session chosen with `/use` (`!use`), or, without a choice, to the last
session that posted. `/unpin` or `/use auto` returns to the latter. `docs/chat-session-pin.md`
has the reasoning.

### Session tag input (#396)

Tags displayed as `#ab12` can be used directly: `/use #ab12` or `/use ab12`
(Telegram also accepts `!use`; Signal uses `!use`). Surrounding whitespace and case
do not affect matching. A bare `#` gives a usage hint and leaves the active session alone.
Normalization lives in `ChatFormatting` rather than each relay, so displayed tags and
bare prefixes follow the same uniqueness and owner checks. Status and reply routing use
bindings or message context, not typed tags; the thread-based relay has no tag command.

## What the Signal service answers (#1161)

Everything that refers to a sent Signal message needs its timestamp: the conversation of a session, a quote, a
reaction to a permission prompt. `signal-cli-rest-api` answers a send with the timestamp as a string, but delivers
incoming messages with numbers. Reading only a number made every sent message look failed, so an owner saw the header
of a session and never its question. `SignalClient` accepts both. Rejected: only the string, because nothing in the
service's interface promises it, and the failure is silent for the person.

From 0.101 the service answers with a list of such objects, one for each kind of recipient. We send to one recipient at a
time, so the list has one entry. `SignalClient` reads both forms, because an installation can run an image of its own.

A message is removed with `DELETE /v1/remote-delete/{number}`, which exists from 0.95. An older service
answers 404, and "working…" stays in the chat. Rejected: `remote_delete_timestamp` in `/v2/send`. The service
ignores it and sends a message without text.

That route has the sender's number in its path, and the default log lines of .NET's HTTP client contain the whole
address. `SignalClient` therefore has an HTTP client without them, as the one for Telegram has.

`tests/SignalServiceProof` runs the hub against the real service program, because a stand-in that answered with a
number had hidden this.

## Updating the Signal service, and the way back (#1166)

signal-cli 0.14.8 and later raise the account files when they open them (account file 10 to 11, database 27 to 32 with the
version in image 0.102). An older one then refuses the account: "Config file was created by a more recent version". A
rollback of the chart alone would therefore end in a new registration of the number.

So the init container `keep-account` (`helm/open-agenthub/files/keep-signal-account.sh`) copies `data` to
`data-before-0.14.8` on the same volume before the newer version starts for the first time. It does so only if there is
an account in the older format and the image holds a signal-cli that would raise it. It never overwrites a copy, and a
copy counts only once it is complete and on the disk. The copy holds the keys of the account, with the same owner and
rights as the original.

If the copy fails, or something without an account is in its place, the service does not start and the log of `keep-account` names the reason; the account is unchanged.
With too little room, enlarge the volume (`chat.signal.storage`) or go back to the image before.

The way back:

1. Scale `agenthub-signal-cli` to 0. Two versions must never use the account at the same time.
2. On the volume, first check that `data-before-0.14.8` holds `accounts.json` and an account file. Then rename `data` to a
   name that is still free, such as `data-after-1`, and `data-before-0.14.8` to `data`. With a name that exists, `mv`
   would put the folder inside it.
3. Roll back the chart to the release that had the image before. Setting only `chat.signal.image` to an image up to 0.100
   does not work any more, see [below](#the-rights-of-the-signal-service-1201).

The copy is a way back only for accounts that were in the older format when it was made. An account that an image of one's
own had raised before is in it as it was, raised.

Messages since the update have moved the encryption keys on, so some chats may be unreadable for a while after going back
to an old copy. This was not tried with a registered number. Delete `data-before-0.14.8` once the new version has worked
for some days: its use falls with every message, and it holds keys.

The image starts as its own user and its start program needs a `/run` that belongs to that user. As root it would take it
over itself, but the chart does not let it gain rights. `keep-account` therefore prepares the folder in an `emptyDir`.
It also removes `jsonrpc2.yml` if an image up to 0.100 left it behind: that image wrote it as root, and the newer one
could not replace it and never got ready. Found only with a volume that the old image had used
(`tests/SignalImageProof`); a new installation starts without it.

### The rights of the Signal service (#1201)

The service runs as user 1000, without capabilities, with a read-only root filesystem and without a service account
token, which it does not use. It writes only to its volume, `/run` and `/tmp`. signal-cli unpacks a library into `/tmp`
and loads it from there, so both folders are in an `emptyDir` that `keep-account` prepares.

An image up to 0.100 starts as root and needs eight capabilities for that. The chart gave them until the release that
brought image 0.102, for installations with an image of their own. Such an image no longer starts: `keep-account` sees its
start program (`/entrypoint.sh`), stops before it changes anything and says what to set. The file is only a sign: an image
of one's own that runs without root but has a file at that path is stopped as well. It starts once the file has another
path.

- *Rejected: a setting that gives the rights back.* It would keep images with an old Java in use.
- *Rejected: refusing by the version in `helm`.* In a mirror the tag can have another name or be missing.
- *Rejected: only the release note.* Most people would read it after Signal is silent.

`JAVA_OPTS` stays. Image 0.101 starts without root and so still works, but its Java is from before the fix for
CVE-2026-114938.

### Messages while no backend listens

The chart sets `JSON_RPC_RECEIVE_MODE=manual`. signal-cli then fetches messages only while a backend is connected; until
then they stay on Signal's server. Before, signal-cli fetched them at once and the service dropped them, so every restart
of the backend could lose answers. In `tests/SignalServiceProof/receiving.mjs`, 5 of 5 messages sent meanwhile arrive
afterwards, and 0 of 5 without the setting. That the server keeps them is the statement of the service's README; it was
not tried with a registered number. Two backends share one subscription and both get every message, as before.

The price: if signal-cli alone restarts inside the container, the service connects to it again but does not renew the
subscription. The backend notices nothing and hears nothing until its next connection, at most 15 minutes after the last
message. These messages come late and are not lost. Accepted, because a backend restarts with every update and signal-cli
alone rarely does. A shorter limit was rejected: every idle installation would reconnect more often.

Rejected for the copy: only a warning in the release notes, which most people would read after the rollback has failed. A copy at
every start was rejected too, because it would replace the one from before the update with files already raised.

## Completion delivery (#656)

A question used to be the only event that could open a conversation. A job that ran
without questions therefore had nowhere to send its final status. Resolve the owner's
current destination again at delivery, including for a job with no conversation.
A share grants access in the app. It does not subscribe the recipient to chat updates.
An instance-wide fallback channel is unsuitable for a new job summary.

Track forwarded input and successful relay posts separately for each channel in
Postgres. A working indicator, a failed post and a post to the other channel are
not answers. A direct message sent outside the hub is invisible to this mechanism.
Use the runtime's turn boundary and the authenticated process exit callback.
Silence on a terminal is unreliable while a tool runs. Keep the existing question
relay for genuine questions and the existing per-channel notification switches.

A short delay lets successive stops collapse and gives a concurrent reply time to
cancel a pending notice. Claim each notice atomically before posting because callbacks
and polling workers can run on different replicas. Retrying an ambiguous network
failure could duplicate a delivered message. Delivery is best effort if a worker
dies after claiming or a chat service is unavailable.

## Delivery does not wait for the hook (#1116)

A long answer goes out in parts, about one per second, and the hooks of Codex, OpenCode and Cursor wait
three seconds. Tied to the hook's request, the delivery ended with it and the chat missed the end of the
answer. The hub now answers the hook at once and delivers from a queue in memory
(`backend/Chat/ChatDeliveries.cs`), one message at a time for each session and chat, in the order they
were reported. At most 20 wait for one session and chat and 500 in all; more are dropped with a line in the
log. Messages about a provider account take the same queue (`AccountEvents`). Before every part after the first the relay asks again whether the chat is still linked and the session
still exists.

What a report means is fixed when the hub accepts it, because its delivery can meet a newer prompt. Every
prompt from chat has an id. The report notes the one that was open, and only that one counts as answered by
it; with none open it answers nothing. A late delivery also leaves the working indicator of the newer prompt
alone. A shared question is recorded only while it is still the session's current one. The chat and its
thread are looked up at the delivery, since the person may have moved them. Plain replies follow the session
whose message arrived last, which is the one the person sees.

The order holds within one replica: two reports of a session that reach different replicas can overlap, as
they could before. What is reported after the queue has ended at a shutdown is delivered within the
request, as it was before.

At a shutdown the hub has 20 seconds for what is running and then 5 to tell the chat that a part may be
missing. The time counts from the signal: the host stops the web server first, and an open terminal can keep
that busy for the whole 30 seconds the pod has. A part that the chat refuses ends the message with the same
hint. A hub that crashes loses what it had not sent.

- *Rejected: a longer timeout in the hook.* It holds up the end of the agent's turn for as long as the chats
  need, and a restart still loses the rest.
- *Rejected: the queue of the copies for Collaborators.* It runs its work side by side, so the parts of two
  answers could mix, and it exists only with the Enterprise licence.
- *Not now: deliveries in a table.* It would survive a crash, but needs a row per chat with the state of every
  part in three relays. A crash in the middle of a delivery is rare. The design is in #1116.

## Current notification settings

Read the owner's notification choice before reusing a conversation. Cache only the
email-to-DM lookup. Invalidating a local cache on save misses changes handled by
another replica. A Slack `!new` command explicitly chooses its conversation, so record
the override at creation and honour that conversation until the override changes.
For older threads without that snapshot, use the current destination. Start a new
thread there because a thread timestamp belongs to its original conversation.

## Text after a finished run (#658)

Treat a follow-up as a request to convert and resume. Only a private Telegram
sender matching the owner's link or an authorised Slack writer can do this.
A group link alone cannot identify who requested the restart. Check access again
before sending to the pod because startup can take time.

Each session has a queue of its own (#937). Rejected: a few lanes that sessions share by their hash. One agent that
did not get ready then held up the replies to other sessions for three minutes each, and nobody was told. Four
sessions per replica start for chats at the same time. That bound covers the start alone: an agent that is waited for
costs the cluster nothing, and four that never get ready would otherwise hold every place. The owner's limit of
running sessions applies as well. At most 32 replies wait per replica and 8 per owner, so that one person's sessions
cannot take everybody's places; over the bounds the answer says so. Whoever waits longer than five seconds is
told once.

Two locks per session, always in this order: the **chat delivery**, held until the message is in, and the
**lifecycle lock**, held only while the session is converted and started (#903). The first lets one reply at a time into
the session, across replicas, and lets a burst restart it once. Replies keep their order within a replica. Between
replicas they do not: each has a queue of its own, and whoever gets the lock first goes first. Pause and the settings need only the second, so they work
while a message waits; a pause ends the wait, and the chat says that the message was not delivered. The expiry
sweep tries both in the same order and leaves the session for its next pass when one is taken. Nobody who holds the
lifecycle lock asks for the delivery, so the two cannot wait for each other. Rejected: one lock through the delivery,
which refused every action on the session for up to three minutes. Re-read persisted state under the lifecycle lock.

An owner handover does not look at the delivery. It refuses a session with a live pod, and one that lost its pod it
moves as paused and with a new callback token. The session is read once more right before the message is sent; a
message that leaves even later carries the old token, which a pod of the new owner refuses. A message is noted for an
answer only while the session belongs to its owner, in one statement that holds the session's row. Otherwise a late
message of the old owner would take the row of the new owner's chat, and an answer waiting there would be lost.

Do not retry ambiguous submissions or inject into an unready prompt. The CLI
resume command deliberately omits the original prompt, so passing a new initial
prompt on resume would lose the reply. Use the runtime's prompt readiness checks. The same message tried again counts as
one prompt in the completion store.

### A draft in the terminal (#1210)

A reply is typed only into a prompt where no person can have left something. Otherwise both would be sent together. The
pod checks this in one step with the write, for both ways a text from a chat takes: `POST /agenthub/messages` with
`chatReply` (a finished or resumed session, files), and the terminal connection (`AgentTerminal.SendInputAsync`: a
running session, and replies through the shared questions). On the connection the hub is told from the page by the
`launch` in its frames, which only the hub sends. The text waits in the pod for its Enter, and both are written together;
without an Enter within five seconds nothing is written. Written at once, the text would stay next to what a person
types in between. A refusal says `person_typed`, and the chat tells the person what to do.

Rejected: following what is in the prompt from the keys. That missed a draft with a line break and one brought back with
the Up key. Reading the screen instead would mean knowing every CLI's prompt, its hints and its placeholders.

What frees the prompt (`agent-runtime/common/prompt-tracker.js`):

- **Typed by hand: the CLI's prompt report for the last Enter, when no key came after that Enter.** Reports come late,
  after a slow hook or at the end of a turn for a queued message. Going by time, as the first version did, gave a second
  draft to the message before it. So Enters are counted, and each report closes one. A backslash or Alt before the Enter
  and breaks inside a paste are text. When fewer reports come than Enters, because one took an entry of a list or several
  messages were reported as one, the prompt stays held until a message is sent after the CLI sat quiet at its prompt.
- **A whole text that we write on a free prompt** (a chat reply, the page's composer, a message of another session)
  leaves it free at its Enter, without a report. All three CLIs send or queue it and take the next text as a message of
  its own, also during a turn. Waiting for the report would refuse the second of two messages written in one turn.
  Exceptions count as left there until the report: an unknown command, and a text whose last word starts with `@` or
  `$`, because the Enter can take an entry of the list it opens.
- **What leaves nothing there does not count**: keys that answer a dialog, the page's buttons for a menu (`menu: true`),
  a recorded command from the page's composer, and the wheel and moves of the pointer, which Claude Code and OpenCode
  have reported. A click counts, because it can take an entry of a list. Otherwise somebody who chose a model in the web app and went away
  would be refused hours later. Commands that do leave text are marked `fillsPrompt` in
  `agent-runtime/<agent>/slash-commands.js`; measure them again when a list is recorded anew.

The price: text typed and erased, and a command typed by hand, hold replies until a message is sent in the session. So
does the page's Stop: Claude Code puts the stopped message and what was queued back into its prompt.

An answer to an open question is typed although there is a draft; Codex and OpenCode take it in the dialog. Claude Code
leaves the keys to the prompt until the draft is sent or cleared, and says so on the screen. The pod refuses the answer
then, and the question stays open for it.

Limits:

- Cursor and OpenClaw have no prompt hook, so nothing is checked there.
- A message from the web app joins a draft in the prompt, so the chat says to send or clear the draft first.
- The pod believes `menu: true`. When somebody answers a menu in the terminal at the same moment, a digit from the
  page's card can land in the prompt without being counted.
- New hub, pod from before this: replies are typed as before. Old hub, new pod: nothing is typed either, but the old hub
  says "answer this dialog in the session" or "Could not confirm submission", because it does not know the reason.

A schedule has no single conversation to resume. Start an interactive copy with
automatic approval off and reuse it for three minutes to group quick replies.
Converting the schedule would remove future runs.

The queue is in memory. When the hub shuts down, whoever still waits is told that the message was not delivered,
all at the same time and once per person and chat for several messages. One that
is just being handed over gets ten seconds to finish, because "not delivered" would be a guess. A crash loses the
queue without a word. Check the conversation before retrying a message whose delivery is uncertain.

## Files in follow-ups (#660)

Queue provider file IDs with the caption. Downloading in the receiver would stall
polling and socket acknowledgements. Downloading before the sender check would
also let a reader spend the owner's quota. Use the thread message for a Slack
file share because the separate file_shared notification has neither the parent
thread timestamp nor the caption. Consuming both would duplicate the turn.

Reserve against the destination session after conversion, stream through the
Workspace upload service and ask the runtime to materialize the completed IDs.
Hard-coded paths would miss object storage and provider-specific paste paths.
Keep the resulting paths across prompt-readiness retries so a delayed CLI does
not cause a second upload. No relay spool or archive extraction is needed.

## Session titles

A chat message names its session with a `ChatTitle`, not with the session's title. The shared text helpers take
only that type, so a new relay cannot pass the title by mistake. `ChatTitles` prepares it like the agent's
messages, with the owner's secret store.

- One read of the store serves all sessions of an owner, also deleted ones, and is kept for 60 seconds. A
  change of a secret forgets it at once on the same replica. Several messages at once share one read, and a
  list asks once. At most 500 owners are kept; the one read first makes room, so sharing and the pause below
  always apply.
- Without the store the message goes out with the short session id, and the next read waits 30 seconds.
- Credentials of MCP servers and the session's own token are not part of the owner's store and are not
  looked for in titles.
- *Rejected: the copies of each session, as for messages.* A list of 15 sessions would take 45 reads, and a
  deleted session has none.

## Copies for Collaborators

On Enterprise, a private Telegram chat, the bot's direct message in Slack or a verified Signal number can receive results, failures
and decisions from a session shared directly with its account as Collaborator. People with access through a group, a project or
a parent session get them when they [switch them on](session-sharing.md#messages-for-access-through-a-group-a-project-or-a-parent-session-949).
A command approval notice names the owner and offers no approval action.
See [session sharing](session-sharing.md#private-chat-copies-for-direct-collaborators-949) for eligibility and removal.

`SharedChatRelay` decides who gets a copy, what it says and whose answer counts. A chat (`ISharedChat`) only
finds the person's conversation, sends, edits and says whether a sender is that person. Rejected: a relay for each
chat. The checks before each send and answer are the part that must not differ, and a second copy of them would.
Each receipt stores its chat. A hub of the version before reads a Slack receipt as a Telegram one, finds no such
link and leaves it alone.

Send the owner's notifications before scheduling copies. An interactive hook
can give up after three seconds, less than the time a chat needs for a long
answer. Sharing the request deadline would lose copies or the owner's message.
The copies use `ChatDeliveries` like the owner's messages, but an instance of their own. In a common one a session
shared with many people could use up the room and the owner's message would be dropped. One queue for each
session keeps its events in order. It hands over to one for each person and chat, across all sessions, so nobody waits for
a slow chat of somebody else. Access and the current chat are checked again for each part, retry and edit. Decision replies use a
delivery receipt and the same conditional update as a web answer.

Somebody can switch on a project with many sessions, and their own sessions write to the same conversation. Telegram and
Slack take about one message a second there. So the copies go out two seconds apart. When a chat refuses a message, the
person's own ones come first: they are repeated up to three times within 30 seconds, as soon as the chat allows. A
copy waits two seconds longer and is repeated until the two minutes of its delivery are over. Rejected: one
repetition for both. A copy could take the place again, and the person's own message was lost (`TelegramClient.Pause`).
At most 100 copies wait for one person and chat; more are dropped with a line in the log.

`chat_completions.failed` marks a waiting notice as a failure, for people who get failures but no results. A hub of the
version before does not write it. Without the mark the notice counts as a result, and people who chose failures only do not get it.
There is one exception to what they chose: a result and a failure reported within the same three seconds become one
notice. It counts as a failure, so they get the text of the result with it. Dropping the notice would lose the failure.

In Slack the parts of a long message follow in the thread of the first one. Only the first has buttons and a receipt:
a reply in the thread names no part. Parts beside each other would leave open which one a reply belongs to.
Slack copies need the app token. Without it the button that turns them off would do nothing.

Signal has neither buttons nor edits:

- A copy is answered by quoting it. A number chooses an option, other text is an answer in the person's own words. The
  quote is looked up before the commands of the chat, so whatever quotes a copy never reaches the sender's own
  session, and a copy never becomes the chat's current session.
- Quoting with `!off` turns the messages off, also when the closing line below is quoted. The short replies to a person's
  own message ("Answer accepted.") are not recorded: they name no session, and the message before them does. Rejected: "off" alone. It can be the answer to "on or off?", which would
  then be lost while the messages stop. `!off` without a quote gets a hint.
- What became of a question follows as one short line for each person, for decisions and for questions that could be
  answered in the chat. Whoever answered there gets no second line, and a copy that only points to AgentHub gets none.
  `shared_chat_receipts.told` keeps it to one line for all parts and hubs. Rejected: Signal's own editing. An edited
  message gets a new timestamp, so a quote of it would no longer find its receipt.
- A quote that fits nothing gets "This message is no longer valid." instead of "No active session". The share may have ended.
- The number decides, as for the owner: verified, switched on, and unique in the database. A receipt also keeps the number
  it was sent to, so a number that now belongs to somebody else answers nothing.

The service (0.94) can lose a message that arrives while it hands over the one before. With that program the second
of two messages was lost in 13 of 14 tries when they came together, and in none of 6 from 5 ms apart (#1166). The hub
never sees it, so its sender gets no reply. An answer is still accepted only once.

While two hubs overlap in an update, both receive each Signal message. The conditional update still accepts one answer,
but the person can get two replies to it.

The queue is in memory. A clean shutdown finishes what is running; a crash or a full queue can drop a copy. We chose
this over replay across restarts because the bot may already have accepted a
message when the hub stops. Replaying could send it twice.

## Ordinary questions shared with Collaborators

Only a non-idle question from the notification hook can open a shared
question. Secret requests need the web app. Decision requests already have
their own identifiers, choices and conditional update.

Keep a durable question identifier because the same session can ask the same
thing twice. An exact reply to a delivered copy carries that identity through
its receipt. Looking up the session's latest question instead would let an old
answer go to a new prompt. Replies from the owner's chat join the same claim
when copies exist. A conditional update in PostgreSQL elects one writer across
replicas. A lock in one process would let two replicas type.

A Collaborator's free text arrives as `[Reply from account] text`. This makes
the author visible and keeps a leading slash such as `/clear` from running as a
command. Structured decision options keep their existing values.

The hook supplies the launch ID and question number when it issues the
question. Store both with the question referenced by each receipt. A dialog
number alone starts over on a new launch. Reading the number for the first
time when a reply arrives would identify the next question if two hooks
were delayed. Without both identifiers the copy links to the web app.

The live terminal check matches both identifiers before the shared claim.
The pod checks them again for each write, including the final Enter. The same dialog rules
apply to the owner and to a Collaborator. A copy also requires the question
to still be open. An idle prompt cannot take a reply to an old question.
If the pod explicitly refuses the first write, the same question can reopen.
A refusal after the first write leaves delivery uncertain.

A reply to another message of the chat is not an answer. It goes the way of an ordinary message, so an idle prompt takes
it as a new task (#1037). If the id of a question's message could not be stored, a reply to it looks the same and can
become a new task, too. *Rejected: refusing every reply that is not known.* That loses an ordinary message whenever the
reports that close a question are lost.

Claim before writing, acknowledge after submission. A failure before any input
can reopen the same question. Once a write might have happened, keep it closed.
Retrying an uncertain submission could type twice. The web app and terminal
send live input directly. A new turn or a closed dialog retires the question,
but an open terminal alone says nothing about whether someone answered.

### Which questions accept a chat reply

A private copy accepts text only for one Claude Code question that takes a
single choice or a written answer. Older runtimes that omit this information,
multiple questions and multiple selections get a summary with a link to the
session. One Enter can advance to the next question or toggle a choice without
finishing the dialog. The same link is used for other CLIs. In a real terminal
with a local model, Codex 0.180.0 selected the highlighted option on Enter and
OpenCode 1.18.35 showed the first option checked without returning the typed
text. Treating a successful terminal write as an answer there would mislead
the person who replied.

The owner's ordinary chat messages resume immediately after delivery. Only
an explicit reply to the recorded prompt still gets its outcome. If the
terminal reports idle, ordinary owner input retires only that stale question
and goes to the guarded prompt. Waiting for either the turn report or the
dialog close would block unrelated messages if both reports were lost.

A reservation expires after 60 seconds by the database clock. Before the
first write a second conditional update checks the reservation ID, deadline
and current dialog. This prevents a delayed writer from using a replacement
reservation. If the replica stops before this check, another reply can reserve
the question. After the check the write may already have reached the terminal.
The next read after 60 seconds then reports uncertain delivery instead of
offering another attempt.

## Replies to a dialog

A terminal reply has two possible destinations, the ordinary prompt and the current
question. The hub reads activity on the same connection it uses to write. For one
single-choice question in Codex or OpenCode, it maps a unique number or exact label
to one digit. Those CLIs submit on the digit. A final Enter is unnecessary. For one
single-choice Claude Code question the existing text path remains available.
A dialog the chat cannot answer gets a link to the session when a public address is
configured. Missing activity leaves the reply unsent. An unknown first turn counts as
a prompt only when the runtime reports it ready.

The runtime counts questions within a launch. A write specifies either the ordinary
prompt or the observed question number. The runtime drains pending screen updates,
checks the current dialog and writes in the same event-loop turn. It repeats this
for each key, including delayed Enter and interrupt keys. A refused write is not
retried automatically. An older image supplies only activity reports, so it cannot
perform the final check. Update the session runtime for that check.

We rejected a single check in the hub because another dialog can appear during
delivery. Matching labels by substring or picking the first match also fails for
overlapping or repeated labels. The raw terminal remains available to the person
operating the session.

## Signal delivery notices (#1193)

A timestamp identifies a send. From 0.101 the service can also report recipient errors alongside it.
With the chart’s 0.102 service all five failure kinds supplied by the local proof returned HTTP 201
and a timestamp. Check errors first. Older timestamp-only replies stay usable, with no way to detect
an unreported failure. Follow a question for plain replies only after its first part has a receipt.

Each notification goes to one person. Retry once only for an explicit network failure naming that
private number, after checking the target again. A timeout may follow acceptance, so repeating it
could deliver twice. Rate limits need time, and an identity or registration problem may need a person.
A failed message does not disable a connection. Sending the warning through the same chat could loop.

The session shows the latest Signal outcome to its recipient only, including a Collaborator receiving
copies. A question warning belongs to the exact pending question. Remember its ID when clearing the
pending flag so another request cannot bring back the warning. Clearing the chat question itself
would take away the ability to answer it from chat when someone opens the session. A fallback after a missing part is
not another delivery. Use the send start time to order outcomes, assuming clocks on the hub replicas
are in sync. Reading the database clock before each send would add a round trip to every part.

A later successful notification replaces
the warning and the page stops showing it after one hour in any case. A decision warning ends with
that decision. If the optional lookup takes over 400 ms, return the session list without hints.
Keep one row per recipient and
session so that a different hub can serve the page. Store neither the address nor message content.
Deleting the account or session removes the row. Other channels and other recipients keep their receipts.
