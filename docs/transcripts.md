# Transcripts: what a session "said", and where that comes from

A session's conversation is read in four places: the Workspace of the web app, a shared link,
the token-authenticated remote API and the MCP tools (`session_logs`, `session_transcript`). The
chat relays also quote from it. This file records how that text is sourced and why; the three
design notes under `docs/superpowers/specs/` (`2026-07-27-clean-transcripts-design.md`,
`2026-08-01-conversation-transcripts-design.md`, `2026-08-02-transcript-noise-compaction-design.md`)
describe the presentation layer they feed and still apply.

## Raw and clean are two different things

The session agent (`agent-runtime/common/server.js`) keeps the last 1 MB of what the agent's PTY
wrote — control sequences, cursor moves, redraws — and uploads that window every 30 seconds to S3
and to the hub (`PUT /internal/sessions/{id}/scrollback`). That is the *raw* scrollback. People
never see it: the user-facing endpoints strip terminal control sequences at the boundary
(`AgentTerminal.CleanTranscript`), which is the decision in the 2026-07-27 note.

The resume path is not a person. A resumed session runs in a fresh pod with an empty buffer, so the
agent asks the hub for its history (`GET /internal/sessions/{id}/scrollback`) and seeds its buffer
with the answer — and from then on persists that seed as part of its own scrollback. The first
implementation answered that request with the *cleaned* text. Every resume therefore replaced the
raw history with stripped text, and the terminal replay of a session resumed twice was a staircase
of half-drawn screens with no colours. The internal endpoint now returns the raw copy
(`ISessionService.GetScrollbackAsync`, `TranscriptReader.ReadRawAsync`); stripping happens only in
`GetTranscriptAsync`, which the user-facing controllers call.

**Alternative considered:** strip at upload time and store only clean text, which would make the
two paths identical. Rejected because the 2026-07-27 note already decided to keep the raw bytes for
terminal replay, and because stripping is lossy in ways we cannot undo later — a better renderer
(or a terminal emulator replay) needs the original bytes.

## One cap

Three places bounded the scrollback, with two different numbers: the agent keeps 1 MB, the Postgres
copy was cut to 400 KB (behind a comment claiming it "matches the agent's buffer"), and the paging
record allowed 1 MB. On an instance without S3 a resume is seeded from Postgres, so it came back
600 KB shorter than what the pod had uploaded, and a poller that trusted `TranscriptPage.MaxChars`
could ask for more than the store would ever hold.

`ScrollbackLimits.MaxChars` (1 MB) is now the one constant: the upload endpoint trims to it and
`TranscriptPage.MaxChars` is defined as it. The agent cannot reference a C# constant; `MAX_BUFFER`
in `server.js` carries a comment naming `ScrollbackLimits`, and `ScrollbackRoundTripTests` pins the
value so a change on either side has to be made knowingly on both.

1 MB rather than 400 KB because the agent's window is the natural upper bound — the hub can never
receive more than the pod holds — and because a Postgres `TEXT` of 1 MB per session is not a
cost worth losing history over. 400 KB had no recorded rationale.

## The native transcript is the source; the scrollback is the fallback

Until now nothing read the files the agent CLIs write for themselves. "Transcript" meant the PTY
scrollback with control sequences stripped, and the Transcript tab guessed at structure with
heuristics (`frontend/src/lib/transcript.js`: spinner glyphs, short-burst suppression, adjacent
redraw dedup). The 2026-08-02 note already said the better long-term source would be semantic
events from the runtime and deferred it. This is that source — not events, but the file the
runtime keeps anyway.

**What is uploaded.** The session agent asks its driver for the provider's own conversation file
(`driver.findTranscript`) on every 30-second persistence tick until one exists, then uploads it
next to the scrollback whenever it changed: the whole file to S3 (`transcript.jsonl`, presigned
`AGENTHUB_TRANSCRIPT_PUT_URL`) and the tail — capped at the same `ScrollbackLimits.MaxChars`, cut
at a line boundary so the first kept line is a whole record — to `PUT /internal/sessions/{id}/transcript`
for the Postgres copy. Unchanged files are skipped by size and mtime; an idle session must not
re-upload megabytes every half minute.

- **Claude Code** names the file from two things we fix ourselves: the session id we pass with
  `--session-id`/`--resume`, and the working directory the PTY starts in, slugged by replacing
  every character outside `[A-Za-z0-9]` with a dash (`docs/session-transfer.md` relies on the same
  rule). The path is known before the file exists — it appears with the first turn — so the driver
  simply checks for it. The chat UI mode (`-p --output-format stream-json`) writes the same file.
  A resumed conversation is the exception: `--resume <id>` finds the file in whichever project
  directory holds it and keeps appending there, also when the pod now starts somewhere else. The
  driver therefore looks for `<id>.jsonl` in every project directory before it names the current
  one (#669, below).
- **Codex** picks the thread id itself after starting and writes
  `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<timestamp>-<id>.jsonl` with a `session_meta` first
  line. The driver scans for rollouts touched since the agent was launched, reads the id from
  `session_meta` and records it in `$CODEX_HOME/agenthub-thread-id` — inside the state directory,
  so the archive a pause uploads carries it to the next resume.
- **Cursor, OpenClaw and OpenCode** have no `findTranscript`; they keep the scrollback fallback.
  OpenCode keeps its conversation in its own database under `~/.opencode`, not in a JSONL file
  the reader could serve.

**Codex resumes by id, not `--last`.** `codex resume --last` means "newest rollout in this
directory wins". A `codex` someone ran from the shell tab, or a thread the TUI opened with `/new`,
becomes the session's conversation on the next resume and the real one is silently left behind —
and because the driver's missing-resume check only fires on an error, nothing would ever say so.
With the id recorded, the resume command is `codex resume <id>` (and `codex exec resume <id>` for
unattended modes), which the pinned CLI documents alongside `--last`. `--last` stays as the
fallback for archives from before the id was recorded. The alternative of storing the thread id in
the hub's session record was rejected: it would need a new callback and a column for a value that
only the pod ever uses, and the state archive already travels exactly where the id has to go.

This could not be verified in a container here (no Codex CLI on the build machine); the discovery
and the resume arguments are unit-tested against the documented rollout layout, and the first
resume on a cluster should be watched for `Transcript: …` in the pod log.

**How it is served.** `SessionTranscripts` is the one place that decides what a reader gets:
`ISessionService.GetConversationAsync` parses the native file (S3, then Postgres) into
`TranscriptEntry` rows — `user`, `assistant`, `tool` (with the tool name), `result` — and every
surface falls back to the cleaned scrollback when there are none.

- The web app's Workspace and shared links read `GET …/conversation`, a `ConversationPage`
  whose `source` says which shape it carries. For `native` the page holds entries and the offsets
  count entries; for `scrollback` it holds text and the offsets count characters, exactly like the
  remote `TranscriptPage`. The frontend treats `nextOffset` as opaque and renders roles only for
  `native`; the heuristics in `lib/transcript.js` now run only on the fallback.
- The remote API and the MCP tools return text, so the entries are rendered as `## User` /
  `## Assistant` / `## Tool: Bash` / `## Result` sections. The rendering is append-only as the
  conversation grows (a test pins this), which is what keeps a character offset valid across polls.
- A chat session's scrollback *is* stream-json in the same line shape as the native file, so a chat
  session from before this change is parsed through the same reader instead of handing the remote
  API raw JSON. The terminal replay (`GET …/transcript`) is unchanged: the ended terminal pane and
  Claude's streaming Workspace need the scrollback as it was.

**What the reader skips, and why.** Claude's `isMeta` lines (command caveats, injected tool
guidance) and `isSidechain` turns (sub-agents the main conversation already summarises); Codex's
`event_msg` lines, which repeat `response_item` lines, and user messages that consist of a single
XML element (`<user_instructions>`, `<environment_context>` — the CLI injecting AGENTS.md, which
would otherwise open every transcript). Thinking and reasoning blocks. Tool arguments and results
are clipped to 2 000 characters: the point of the transcript is what was said and done, not a
second copy of every file the agent read.

**Alternatives considered.** Parsing in the session agent and uploading entries instead of the
raw file was rejected because the raw file is also the resume state, so uploading it whole costs
nothing extra and keeps the parser in one language with one test suite. Replaying the raw ANSI
through a terminal emulator (the 2026-08-02 note's other option) recovers a final screen, not a
conversation. A separate `ISessionStore` interface member for every fake in the test suite was
avoided by giving the new store and service members default implementations; only the real
implementations override them.

## The Workspace renders prose as markdown, everything else verbatim

A native page's `user` and `assistant` entries are what the person and the model wrote, and
both write markdown: headings, lists, fenced code, tables, the occasional mermaid diagram. The
saved conversation renders those two roles through the same escape-first renderer the streaming
Workspace uses (`lib/markdown.js`, diagrams via `lib/mermaid.js`), so a turn looks the same
whichever transport delivered it. (This was the Transcript tab's rule; the Workspace timeline
rendered only the model's turns as markdown and took the person's over when the tab went, #113.) The styles for rendered markdown live in
`style.css` under `.md` for that reason — they used to be scoped to the chat pane, and the
workspace branch had grown a second global copy (`.workspace-markdown`) that was dropped when it
was merged, before the two could drift.

Tool calls, tool results and the scrollback fallback stay in a `<pre>`. A diff, a shell listing
or a stack trace contains `*`, `_`, `#` and `|` in positions that are not markup, and the
renderer would turn an honest `git diff` into stray emphasis and broken tables. The renderer is
escape-first, so this is a presentation choice, not a safety one: agent text cannot inject
markup either way.

## The Workspace follows a running session

The Transcript tab used to load once when opened and never again while the session ran; a person
reading it saw the state of the first click. The Workspace polls `…/conversation` every second
from the cursor of the last page while it is shown, the browser tab is visible and the session is live,
appends what comes back (`mergeConversationPage`), and fetches once more when the phase settles —
the session agent uploads a last time as it exits, and that tail would otherwise be missing until
the next visit.

**A running session is read from its pod (#111).** Following the uploaded copy put the Workspace
up to 30 seconds behind the terminal, which is how often the pod uploads. For a running session
the hub now asks the session agent for the transcript itself: `GET /agenthub/transcript?from=<byte>`
(callback token) answers the whole lines appended since that offset, with the file size and the
next offset. `LiveTranscriptReader` keeps, per session, the offset and the entries parsed so far,
so a poll moves only what the CLI wrote since the last one; a file shorter than the cursor or a
new pod starts that session over from zero, and a runtime without the route (404) is not asked
again for five minutes and gets the stored copy. Measured with Claude Code 2.1.287 against a mock
Messages API, through this branch's `server.js`: a reply reached the hub 0.15–0.24 s after the
model finished it, against 8–20 s on the upload path; the browser's one-second poll adds at most
a second.

Rejected: pushing appended lines over the agent WebSocket. In terminal mode that socket carries
raw PTY bytes, so the lines would need a second framing, and the browser would need its own
parser for every provider's format when the hub already has one. Also rejected: uploading on
every change instead of every 30 seconds — the pod would PUT the whole file to S3 and a megabyte
to Postgres several times per turn, for every session, whether or not anyone is looking. The live
read costs nothing while nobody is.

### A record longer than one page (#452)

The route returns whole lines only, at most 8 MiB, and ends a page at its last newline. Codex
writes an image tool result (`view_image`, a browser screenshot) as one line holding the image as
a data url, and a compaction repeats every image of the history in one line. With the pinned
Codex 0.166.0, one `view_image` of a 12 MB PNG wrote a 13 MB line. That page had no newline, so
the route answered "nothing new" at the same offset on every poll: the hub never read another
turn, the Workspace stopped while the agent went on, and every message sent after it stayed
"waiting for the agent to take it" because its user turn never arrived.

Now a first record longer than a page is read in full (up to 32 MiB), masked, and its longest
strings are cut to 2,048 characters until the line is under 1 MiB (`common/transcript-records.js`).
The cursor moves past the original bytes. Masking comes before the cut, because a cut through a
secret would leave its first characters unmasked. A record still being written holds the cursor
until its line ends, as any partial line does. Longer records, or ones that stay too large after
cutting, are skipped, and the cursor still moves past them.

Rejected: skipping every oversized record. A user turn that carries an image is one such line, and
dropping it loses the person's words, which pending messages are matched against. Also rejected:
a larger page. Some records are bigger than any bound the backend can buffer per viewer
(*Multiple viewers and a slow pod*), and a large page only moves the point where the cursor
stops. Nothing that is cut was shown anyway: the reader clips tool output to 2,000 characters
and takes no image data from the transcript.

### A sent message counts as taken without its outer whitespace (#452)

A Workspace message stays pending until the conversation holds its user turn. Codex 0.166.0
records a submitted message with its leading and trailing whitespace removed. Measured in the
real TUI, `"a\n"`, `"a   "` and `"   a"` are all recorded as `"a"`. Composer text that ended in a
newline therefore never matched. The match now trims both sides. Everything between them still
has to be identical, so a quote or a whitespace variant of another message cannot consume it.

## A resumed pod catches its transcript up from the hub (#146)

After a restart the Workspace briefly showed the previous run and then dropped its last turns.
The hub showed its stored copy while the pod came up, then read the new pod's file live. That
file comes from the state archive, which is written at most every two minutes
(`docs/state-archive.md`) and is missing the end of a pod that died without its SIGTERM. The
transcript, by contrast, reaches the hub every 30 seconds. So the live file was shorter, and
`mergeConversationPage` reloaded from it. The pod's next upload then replaced the hub's copy
with the shorter file, so those turns were gone for good. The resumed agent never had them
either. Reproduced with Claude Code 2.1.287 in this repo's `server.js`, killed without SIGTERM
after the archive had turn 1 and the hub turns 1 and 2:

- The pod's live route served turn 1 only.
- The resumed model was sent turns 1 and 3.
- The upload after the restart held turns 1 and 3.
- Replaying the hub's real `SessionTranscripts.PageAsync` pages through the Workspace merge gave
  *U1 U2 A2* while the pod was down and *RELOAD → U1* once the agent was up.

With the change, the live route served turns 1 and 2 from its first answer, the model was sent
turns 1, 2 and 3, and the view went on from *U1 U2 A2* to *U1 U2 A2 U3 A3* without a reload.

**What the pod does.** On a resume, after the scrollback seed and before the agent starts, the
session agent asks `GET /internal/sessions/{id}/transcript` for the stored file: the S3 copy
joined with the newer Postgres tail, exactly as uploaded. If that copy is longer than the restored
file and starts with it, it is the same append-only file further on, and the agent appends the
difference. The comparison is made against the restored file masked the way uploads are, because
the hub only ever received the masked text. The turns appended from it therefore reach the agent
with secrets masked. A copy that does not start with the restored file is a different history.
That also covers a hub that does not answer within 15 seconds. In both cases the archive is
resumed as it is, which is the old behaviour. Until this has settled, the transcript route
answers "no file" and nothing is uploaded, so neither the hub's live read nor the 30-second
tick can see the older file.

**Rejected:**

- **Merging stored and live in the hub**, which would be "keep the previous run's entries and add
  the live ones". The agent would still resume without the missing turns. Its first upload would
  still overwrite them, so the hub would need a separate per-run history to merge from. The view
  would also disagree with what the agent knows.
- **Archiving the state on every tick.** That is the cost `docs/state-archive.md` removed, and it
  still loses what a pod writes between its last tick and its death.
- **Replacing the restored file with the hub's copy.** On an instance whose S3 copy is stale, the
  hub has only the capped Postgres tail. When the copies disagree, the agent's own state is the
  one its other files (todos, file history) were written alongside.

**Not covered:** a resume that restored no state archive at all, where the CLI starts a fresh
conversation. It writes a new file, and its upload replaces the stored one as before.

## Long transcripts are read from their tail (#620)

The transcript object in storage is the provider's whole file, and nothing limits its size: the
pod uploads the file as it is, and a session that runs for weeks writes hundreds of megabytes,
most of it tool output. Every conversation page, every remote API or MCP read, and every resume
catch-up read that object whole into one string. Measured against the real backend, Postgres
and object storage, with the backend held to the chart's limits (one CPU, a 384 MiB GC heap,
which is what .NET takes from a 512 Mi container):

| Transcript | Before | After (8 MiB window) |
|---|---|---|
| 12 MB (Claude) | 175–350 ms | 80–320 ms |
| 47 MB (Claude, Codex) | first read failed (500), then 0.5–0.65 s | 65–90 ms |
| 190 MB (Claude, Codex) | failed (500) on every read | 64–154 ms |
| 8 viewers of the 190 MB session at once | 8 × 500 | 8 × 200, about 250 ms each |
| backend peak RSS over the run | 550 MB, heap exhausted | 427 MB |
| running 190 MB session, first poll | newest entry from about a fifth of the way in | newest entry |
| resume of the 190 MB session, archive missing 10 % | 500, agent resumed without the last 19 MB | appended, file identical to the original |

A failed read showed "Could not load the conversation" in the Workspace.

**What changed.**

- `TranscriptTail` reads the newest 8 MiB of the object, with one HEAD and one ranged GET. It
  starts one byte early, so it can tell whether the cut fell on a line boundary, and drops the
  partial first line.
- A cut conversation starts with a separator entry ("Earlier messages are not shown"). Its id
  is a hash of the first line kept. `ConversationPage` takes the first boundary as the
  conversation's id, so when a new upload moves the window, the Workspace reloads. It does not
  keep reading entry offsets that now point at other entries.
- The live follow of a running session places its cursor at the same tail. The pod's first
  answer carries the file size. A long file therefore costs that one chunk, unparsed, and a
  short file costs nothing extra. Before, the follow read the file from byte zero at 32 MiB per
  poll. For several seconds the Workspace showed an old part of the conversation as the newest,
  then appended the rest 500 entries per poll.
- The resume endpoint streams. The pod still needs the whole file, because it compares the
  file with what it restored (#146). The hub decides from the newest window and the database
  tail which bytes to send: the object, or its prefix up to the join, then the tail. These are
  the bytes the whole-string rule gave. The conversation shown is the newest window of the same
  join, decided by the same code.
- A database copy can be older than the window, for example when a pod's object upload went
  through and its callback did not. Its join then lies before the window, and the object is
  searched for it by streaming it once, with flat memory. The first version skipped that search
  and appended the copy after the window. That put older turns after newer ones: in the
  Workspace, and through the resume endpoint in the file the CLI continues. A 190 MB resume
  with this search took 2.2 s, against 0.4–1 s without it.
- Parsing walks the text line by line instead of splitting it, which held a second copy.

Nothing in storage is changed. The window bounds what is read and shown, not what is kept, and
the state archive still carries the whole native file for resume and download.

**What it costs.** Earlier messages of such a session can no longer be loaded in the Workspace,
the shared view, the remote API or the MCP tools. While a long session runs, the stored window
moves with every upload, so entry and character offsets into it shift. The scrollback behaves
the same way past its 1 MB (*One cap*). The Workspace notices because the separator's id
changes, and it reloads. A remote poller should reload when `conversationId` changes.

**Why 8 MiB.** Eight concurrent opens of the 190 MB session peaked at 427 MB of RSS under the
384 MiB heap, below the 512 Mi limit with room for the rest of the backend. In the measured
sessions 8 MiB of JSONL is roughly 1,400 conversation entries, about three "Load earlier"
pages beyond the first.

**Rejected:**

- **A larger memory limit.** It moves the size at which a session fails. The cost of each read
  still grows with the file, per viewer and per page.
- **Parsing the object as a stream instead of a string.** Memory would stay flat, but every page
  would still read and parse the whole file at one CPU. A page counted from the end (`offset=-1`)
  needs the total number of entries, which only a whole parse gives.
- **Caching the parsed conversation per session.** The memory moves into a cache that every
  replica keeps for every long session someone opened.
- **Trimming the object at upload.** Only a new runtime would do it, and existing objects would
  stay as they are. It is done as well (below), not instead of reading less.

### The stored history is bounded too (#620)

Reading less fixed opening a session. Storage still grew without limit, and the history beyond
the window could not be shown anyway. The window is now a setting, and the stored copy is kept
to it.

- **`agent.historyMaxMiB`** (default 8, 1–64) sets the window: what the hub reads and follows
  live (`AgentHub:HistoryMaxMiB`), and what the pod keeps in object storage
  (`AGENTHUB_HISTORY_MAX_BYTES`). Outside 1–64 MiB, the backend clamps the value and the pod
  falls back to 8 MiB. 64 is an upper bound, so that a slip such as 800 cannot bring back
  whole-file reads.
- **The pod uploads only the window.** A file longer than the window goes to object storage as
  its newest part, cut at a line boundary. That part is read from the end of the file without
  reading the rest. The hub's database copy (1 MB) is read the same way. Before, the pod read
  the whole file into memory on every 30-second upload. The CLI's own file, and with it the
  state archive, is never cut. Resume and "download state" keep the whole conversation.
- **Existing copies are trimmed once.** `TranscriptHistoryTrim` runs two minutes after the
  backend starts and then daily. It cuts every stored `transcript.jsonl` above the window to
  its newest part.
  - One replica runs a pass, under a Postgres advisory lock.
  - A session is trimmed under the lock that resume and deletion take, and only when no pod,
    schedule or job of it exists that could still upload. This is the producer check of
    `docs/claude-state-backup-cleanup.md`, now shared as `SessionProducers`. A running session
    is left alone: its pod's next upload is already bounded.
  - A trimmed copy is inside the window afterwards. A repeated pass therefore changes nothing,
    an interrupted one continues where it stopped, and a busy session is tried again the next
    day.
  - Each trimmed session is logged with its sizes, and each pass with its counts.
  - `agent.historyTrimExisting: false` turns the pass off. Stored copies are then kept as they
    are and still read only up to the window.
- **The catch-up (#146) accepts a newest-part copy.** The hub's copy no longer starts where the
  restored file starts. The pod therefore looks for the copy's first line in the restored file
  and checks that the restored file continues from there exactly as the copy does. It then
  appends what the copy has beyond that.
- **A catch-up never repeats a line.** After trimming, a database copy older than the window can
  no longer be found in the object. The hub then appends it after the window, which is the
  whole-file rule's fallback for copies that do not overlap. A pod would write those older turns
  after newer ones into the file the CLI resumes. The transcripts only append, and every line
  carries its own id or timestamp. A continuation that repeats a restored line is therefore
  refused, and the archive is kept.

**Measured** on the same rig as above (real backend and Postgres, S3-compatible storage, a
kube-apiserver; the branch's `server.js` with the Claude driver for the pod):

| | Result |
|---|---|
| First pass, two replicas on one database | One replica trimmed 5 paused sessions from 491,413,184 to 41,918,376 bytes and skipped the running one. In a second run with three new sessions, one replica logged "another replica is running one" and the other trimmed 107,739,567 bytes to 25,149,881. |
| Second pass | 4 copies within the window, nothing trimmed except a copy uploaded whole again since. The running session was skipped again. |
| Resume of a trimmed 47 MB session, archive missing 10 % | appended 4,741,200 bytes, file byte-identical to the original |
| The same with the previous runtime | "archive is current": the previous rule took a copy shorter than the restored file as older, and the agent resumed without the last 4.7 MB |
| Resume of a trimmed 190 MB session, archive missing 2 % | appended, then byte-identical |
| Archive missing 10 % of 190 MB (19 MB, more than the window) | "different history, kept the archive": a catch-up can only recover what the window holds |
| Trimmed object, database copy older than the window | with the guard, "repeats restored turns, kept the archive". Without it, the file grew to 190,681,921 bytes against the original 189,693,150. |
| Following a live session with the whole window loaded (1,494 entries, 12,492 DOM nodes) | each new turn on screen within the 1 s poll; one long task of 60 ms over 8 turns |
| Terminal mode, ended session (1 MB scrollback) | 232–249 ms to text on screen |

**What is no longer kept.** The object-storage and database copies of a long session's
transcript hold its newest `historyMaxMiB` only. Older turns cannot be shown in the Workspace,
shared links, the remote API or the MCP tools, and raising the setting later does not bring
them back. They survive only in the state archive, as part of the CLI's own file, which a
resume continues and "download state" returns. The terminal scrollback was already limited to
1 MB and is unchanged.

**Rejected:**

- **Trimming on the next open or save instead of a pass.** An open is a read, and it would have
  to take the resume lock and check for producers on a viewer's request. A session nobody opens
  again would keep its copy for good.
- **A progress table for the pass.** Trimming is idempotent and the scan is one listing per
  session. Remembering a position would add a schema and a cursor that goes stale when
  sessions are deleted, and save nothing.
- **Conditional writes (`If-Match`) instead of the producer check.** The S3-compatible server used
  here accepted a stale `If-Match` (`docs/claude-state-backup-cleanup.md`).
- **Cutting the state archive or the CLI's file.** That is the agent's memory of the
  conversation. A resumed agent would lose what it was told, which is not what "the UI loads
  slowly" asked for.
- **Virtualizing the conversation list.** At the default window the whole history is about
  1,500 entries. Following a live session with all of them rendered cost one 60 ms long task
  in eight turns. A virtual list would complicate scroll anchoring, search and "Load earlier"
  for no measured gain. At 64 MiB, about 12,000 entries can be loaded by clicking through, which
  is the case to revisit.
- **Bounding the hub's database copy by the same setting.** It is already 1 MB, the size of the
  scrollback (*One cap*), and it is what the catch-up joins against.


Proof scripts and the steps to rerun them: `tests/HistoryBoundProof/README.md`.

## Upload urls expire; the copies are read freshest first (#111)

The presigned urls a pod gets in its environment are signed for twelve hours. A session that ran
longer kept uploading to S3 and got a 403 every time, which nothing reported, while its callback
to the hub kept updating the Postgres copies. Both readers preferred S3 whenever it was non-empty,
so every session older than twelve hours showed a conversation frozen at that mark — the "does not
update at all, not even after 30 seconds" in #111 — and its state archive froze with it, so a
resume after that restored twelve-hour-old state. Reproduced against a real S3 server
with the backend's own `S3ArtifactStore`: after the url expired, Postgres held three
entries and the hub served one.

Two changes, because pods already running cannot be changed:

- **The session agent re-mints its urls** every six hours through `POST /internal/sessions/{id}/artifact-urls`,
  half the signing period, so one failed refresh leaves time for the next. Only an http(s) url the
  hub returned replaces one. Because these urls now arrive over the network, none of them reaches
  a shell any more: the state archive is built by the shell script and uploaded by `curl` run
  with an argument list, as the scrollback and transcript are.
- **The hub reads both copies** (`TranscriptReader.ReadTranscriptAsync` / `ReadScrollbackAsync`).
  The pod writes Postgres after S3 on every tick, so a Postgres copy that S3 does not contain is the
  newer one. For the scrollback both are the same window and Postgres is taken; for the transcript
  Postgres has only the capped tail, so the history before it is kept from S3, joined at the tail's
  first line. This is what makes sessions on older runtime images follow again without a restart.

Rejected: comparing timestamps. Neither copy records when it was written in a way the other can be
compared with — the Postgres row's `updated_at` moves for every status change — and the content
check needs no new column.

A page that cannot be appended is not appended: `length` going down, the server clamping the
offset, or the source switching from `scrollback` to `native` (the first upload landing after the
view opened) all mean the cursor no longer points into the history the view holds, and it
reloads from the start. Stitching the two would show a conversation that never happened.

## No separate Transcript tab

The session view had a Transcript tab next to Workspace and Terminal. Since the Workspace became
the default surface (`docs/agent-workspace.md`), both read the same `…/conversation` page
through the same `loadTranscript`/`refreshTranscript` code and showed it twice, once as cards
and once as a timeline. The tab was removed (#113); nothing the backend serves changed.

What the tab had and where it is now:

- **The conversation, native or scrollback, with markdown and diagrams**: the Workspace timeline,
  which already drew both sources (*Conversation* / *Terminal history*) and mermaid diagrams. It
  now renders the person's turns as markdown too, as the tab did.
- **"[no saved transcript]" for a session with nothing saved**: the timeline used to invite "Give
  your agent a task" whenever it was empty, also on a finished run or a read-only share, where no
  composer exists. It now says *No saved conversation.* unless the person can give this session a
  task.
- **Retry on a failed load and following a running session**: already shared code.
- **Download, a raw/clean switch and search** were not features of the tab. Search exists in the
  Workspace (*Find in conversation*); the cleaned terminal text of an ended session is still
  replayed in the Terminal view (`GET …/transcript`); the raw scrollback stays an internal
  resume input, as above.

Kept, because they do not depend on the tab: a shared link (it renders the same session view,
read-only, and opens on the Workspace by default), the remote API and the MCP tools
(`session_logs`, `session_transcript`), and the chat relays.

Rejected: keeping the tab for read-only viewers only. They get the Workspace without a composer,
which is the same page, and a second rendering of the conversation is a second place for the
two to drift apart, as the markdown styles already had once.

## The notification hook filters by type, not by the word "permission"

`agent-runtime/claude/hooks/notify-hook.sh` is the one place a real JSONL transcript was already
read: it replaces the CLI's generic "waiting for your input" with the last assistant text from
`transcript_path`, so the chat relays quote the actual question. It dropped notifications whose
message matched `/permission/i`, meant to keep the permission prompt (handled by the PreToolUse
hook) out of the messengers. The regex also swallowed every genuine question that contained the
word — "do I have permission to force-push?" never reached anyone.

The pinned CLI sends `notification_type` with every notification (verified in the 2.1.28x binary:
`permission_prompt`, `idle_prompt`, `auth_success`, `elicitation_dialog`, …). The hook now drops
`permission_prompt` and `auth_success` by type and forwards everything else; a payload without the
field (an older CLI) is matched against the one fixed phrase `Claude needs your permission`, not a
substring. The extraction itself is now under test with a fixture transcript: the last assistant
line that has *text* wins, a trailing tool call or a half-written line does not.

## Smaller things fixed on the way

- **A fast crash no longer forfeits the resume.** The Claude driver treated any non-zero exit
  within ten seconds of a `--resume` launch as "no saved conversation" and relaunched fresh,
  dropping `--resume` for good. An expired login and an unreachable API are the two fastest ways
  for a resume to die, and both used to cost the history. Only the CLI's own "No conversation
  found" counts now; the Codex, Cursor and OpenClaw drivers already matched their CLIs' words.
- **The ended-terminal replay sets `convertEol`.** The saved transcript comes back with control
  sequences and carriage returns stripped, so its lines end in a bare `\n`, which xterm renders
  as a staircase. The option is set only for the replay: a live PTY sends its own `\r\n`, and
  converting there would alter raw-mode output.
- **Dead code removed:** `AgentTerminal.ReadScrollbackAsync` (a websocket scrape of the pod
  nothing called since transcripts moved to storage), `SlackThread.PostedLen` and
  `SetPostedLenAsync` (from a design that streamed transcript into the thread; the column stays
  in the table at its default), and the `model`/`lastResult` bookkeeping in the chat log that no
  component displayed.

## Compatibility

For the live read (#111): a pod from an older runtime image answers `/agenthub/transcript` with
404 and is followed through the stored copy, now read freshest first; it keeps its expiring urls
until it is replaced. A hub older than the image answers `POST …/artifact-urls` with 404, and the
agent keeps the urls it has.

Nothing changes for sessions created before this: no `transcript.jsonl` exists,
`GetConversationAsync` returns null, and every surface serves what it served before. A runtime
image older than the hub ignores `AGENTHUB_TRANSCRIPT_PUT_URL`; a hub older than the image answers
the new `PUT …/transcript` with 404, which the agent treats like any other failed best-effort
upload.

## A live read confirms the pod before sending its token (#133)

The status IP is advisory: a deleted pod's address can already belong to another session.
Before **each** transcript HTTP round, the hub checks the cluster for a running, non-deleting
pod named `session-<id>` with the session and agent labels and the same IP. An absent, changed
or unconfirmable identity returns the stored copy without sending the callback token. This uses
the existing live-pod resolver, with no confirmation cache; even the second round and the next
poll must confirm again. The real HTTP regression exercises the actual cluster SDK transport,
a stale IP before the first read, a valid read, and IP reuse after that successful read.

Rejected: trusting the earlier session status or briefly caching a positive confirmation. Both
retain the stale-IP window. A challenge protocol would keep the token off the wire altogether,
but needs a coordinated runtime rollout; a transcript-only credential likewise needs new
issuance and validation on both sides. Fresh cluster confirmation works with existing pods.
There is still a race between the confirmation and the network request; eliminating that race
requires the challenge protocol or authenticated transport to the pod.

Four 8 MiB rounds are sequential, not four simultaneous bodies per viewer. The singleton now
admits one download/parse read at a time across sessions and streams each response into an
enforced 8 MiB cap, with a five-second body deadline. Automatic redirects are disabled: their
destination has not passed the identity check. Cluster confirmation also has a five-second
deadline, and an unavailable cluster sends the caller to the stored copy.

A rootless real-HTTP probe opened 24 distinct sessions, each consuming four exactly 8 MiB
JSONL chunks (96 requests, 768 MiB transferred). The chunks contained an ignored record so the
probe isolated transient parsing costs rather than retained conversation text. With four readers
and an unconstrained heap it reached 1,091,224 KiB peak RSS and allocated 5,541 MiB in total.
With a 384 MiB heap budget (the default 75% of the chart's 512 MiB backend limit), both four and
two admitted readers exhausted the heap. One reader completed all 96 requests with 441,980 KiB
peak RSS and 128 MiB managed memory at the end. The suite also checks that while one session holds the slot, 23 other sessions finish
with the stored-copy fallback before that first read is released; a subsequent read can use
the slot again. Oversized responses fall back without parsing.

Rejected: lowering only the rounds per poll, which slows catch-up but leaves simultaneous viewers
unbounded; two or four active readers, which failed the constrained probe. Serialization trades
catch-up latency for memory headroom. These measurements include the probe host and server,
not the full backend under production traffic. Parsed history remains proportional to followed
session history and is evicted after ten idle minutes; the admission limit is not a total process
memory bound. Production-scale retained-history memory still requires measurement under the
deployment's session and history sizes.

### Multiple viewers and a slow pod

The single slot protects the backend heap across all users; a per-session gate alone would
allow every distinct session to allocate an 8 MiB response and its parser state simultaneously.
Multiple viewers of one session share its existing offset/history rather than separate caches.
Admission to the global slot is non-blocking: when another session already holds it, the reader
returns null immediately and the conversation path serves the stored copy. A slow pod therefore
cannot put unrelated sessions in a global wait queue. Later Workspace polls retry live admission.

Rejected: awaiting the global slot, which makes one stalled pod delay every queued viewer;
per-session admission only, which loses the measured aggregate memory bound; and two concurrent
live readers, which exhausted the constrained heap in the probe above. The tradeoff is freshness:
under sustained contention a session may keep receiving its periodically uploaded transcript.
There is no fairness or one-second live-update guarantee under load; production measurements
may justify smaller chunks and a fair scheduler later. The recorded 24-session memory probe used
queued admission to measure all 96 reads; non-blocking admission keeps the same single-reader
allocation bound while avoiding that queue.

### Clearing a running conversation

The launched process owns the active conversation, rather than the first transcript the
session agent finds. Claude's pinned CLI updates `~/.claude/sessions/<pty-pid>.json` on
`/clear`. Codex's managed `SessionStart` and `UserPromptSubmit` hooks report its rollout
and thread ID; the hook records process ancestry so discovery can match the launched PTY.
Title helpers have no transcript path and are ignored. This rejects newest-file discovery:
a shell-tab CLI or a subagent can write a newer transcript without changing this session.

Discovery runs on live reads and persistence. A switch resets upload deduplication, updates
archived resume metadata, and emits **Conversation cleared**. The native conversation file
stays untouched. Prior conversations and clear boundaries are archived as a Workspace history
prefix; live reads and uploads concatenate that prefix with the active native transcript.
Logical byte offsets include history, so previous turns remain readable above each boundary.
A stable history identity lets later clears append naturally; `X-Transcript-Id` resets a
reader transitioning from a single native file to combined history, even when it grew.
Resume catch-up extracts only the segment after the final boundary: copying the complete
Workspace view into the native transcript would silently undo the context clear. Keeping
history only in backend memory was rejected because pause/resume and an unopened Workspace
must retain it too. Discovery also polls while no viewer is attached.

#### A switch waits until the CLI writes the new file (#669)

An autonomous Claude run converted to interactive showed its old turns, **Conversation
cleared**, and nothing after it; every message sent from the Workspace stayed "sent, waiting for
the agent to take it" while the agent answered them in its terminal. The converted pod started
the CLI in another directory than the autonomous run had. `claude --resume <id>` (2.1.319) found
the conversation under the original directory's slug and appended there; the driver named
`<slug of the current directory>/<id>.jsonl`, a file nobody ever wrote. The session agent took
"restored file differs from the found one" for a clear, moved the old turns into the history and
followed the empty file.

Two changes, each enough on its own for that case (`tests/ConvertResumeProof`):

- The Claude driver looks for `<id>.jsonl` in every project directory before naming the current
  one, as the CLI does. The same id in two directories is one conversation
  (`sameTranscriptConversation`), so a session whose saved state already names the unwritten path
  moves to the real file without a second divider.
- The session agent adopts a different transcript only once it exists, and keeps following the
  previous one until then. After `/clear` the old file is complete and the new one appears with
  the first turn, so the wait changes nothing there; a lookup that names a path no CLI writes can
  no longer empty the Workspace.

Rejected: comparing the working directories of the two pods and refusing the resume, or
re-launching in the old directory. The directory is not ours to keep fixed — a session handed
back from a person's machine (`docs/session-transfer.md`) never had the pod's — and the CLI
already resumes correctly; only our lookup was wrong. Waiting for growth (switch only once the
old file stops growing) was rejected too: an idle old file and a new file that exists are both
normal after `/clear`, and existence is what the CLI itself creates with the first turn.

Claude Code 2.1.319 can also ask, on `--resume` of a session over 70 minutes old and over 100k
tokens, "This session is … old and … tokens … We recommend resuming from a summary" (a server-side
flag; it did not appear against the API-key mock, so it is not reproduced here). Its summary choice
calls the CLI's compaction; `/compact` after a resume, run with the real CLI, stayed in the same
file, so neither choice is expected to move the transcript. The runtime does not answer the
dialog: full or summary is a cost decision for the person. Whether the Workspace's CLI-menu notice
recognises this particular dialog is unverified; the terminal always shows it.

Claude resumes the recorded session ID; Codex resumes the recorded thread ID. OpenCode's
message plugin records the top-level session and resumes with `--session` after `/new`.
Older archives without a marker retain the provider's existing fallback. OpenCode still
has no native Workspace transcript: its conversation lives in its database and the Workspace
uses terminal scrollback. Exporting that database is a separate change; this fix does not
introduce a second transcript format or couple discovery to its database schema.

Verified on 2026-10-18 with the pinned Claude 2.1.287, Codex 0.160.0 and OpenCode
1.18.35 CLIs against local recording model endpoints. Claude `/clear` and Codex `/new`
were driven through real PTYs inside the common session server, then that server was
restarted: the native transcript excluded the before-clear turn and included both the
after-clear and resumed turns. The uploaded/readable view retained all three above/below
the boundary. OpenCode's recorded new session matched its real database and accepted a
new turn when launched with `--session`. Chromium drove the real Workspace composer
through the real backend live reader and verified owner history above the boundary and
new turns below it. These are local runtime proofs, not a rebuilt image or cluster rollout.

## Which pod gets the token (#177)

The live transcript was the first caller to confirm the pod (#133), and context clear had its own
copy of that check. Every other request that carries a session's callback token or a credential
still went to the stored IP:
- session files;
- the Workspace diff, slash-command discovery and terminal attachments;
- fleet message delivery;
- the account, login-refresh and git-token pushes;
- the runtime drain.

Against a real API server that placed `session-s1` at another address, all six callers the probe
drove sent their token to the stale IP: git push, login refresh, diff, commands, message and
file.

They all go through one helper now, `IAgentPodRequests.SendAsync(sessionId, request, …)`
(`backend/Services/AgentPodRequests.cs`). It confirms the request's IP as the session's live
agent pod immediately before sending, with the resolver from #133 and no cache. When the address
is not confirmed, it throws `AgentPodNotConfirmedException` and sends nothing. The exception is an
`HttpRequestException`, so each caller's existing "pod unreachable" handling applies unchanged.
Message delivery reports it as `pod_not_confirmed` instead of `pod_unreachable`. The helper owns
the only HTTP client these callers use, registered with `AllowAutoRedirect = false`. Each call
passes its own timeout, which bounds the send the way `HttpClient.Timeout` did before.

The same probe, run on the branch, with the real `KubernetesAgentPodIdentityResolver` and the DI
registration:

| Case | Result |
|---|---|
| Stale IP | Nothing reached the stand-in pod. |
| The live pod's IP | All six requests arrived with their tokens. |
| The live pod answers 307 to another address | Nothing reached that address. |
| The pod has a deletion timestamp | Nothing was sent. |

Rejected:

- **A check per caller.** That is what existed: one copy in the transcript reader, one in
  context clear, and none anywhere else. The next caller would have started without one again.
- **The check in a `DelegatingHandler` on a shared client.** The handler does not know which
  session a request is for unless the caller smuggles the id through request options. A request
  without it could then only be refused at runtime. As a parameter of `SendAsync`, the session id
  cannot be left out.
- **Trusting a pod address read from the API a moment earlier.** The git-token and account
  switches do read it live, but the pod can still be replaced between that read and the send. One
  path for all keeps the rule simple: confirm, then send.

The race between the confirmation and the send remains, as described under #133.

### A person's keys go to the confirmed pod too (#229)

The terminal WebSocket (browser ↔ pod, `TerminalProxy`) and the chat relays' replies
(`AgentTerminal.SendInputAsync`, from Telegram, Signal and Slack) carry no token. They do carry
what a person types, and that can be a password pasted into a prompt. On main both connected to
the stored address unchecked. In the same probe they delivered a typed terminal line and a
relay reply to the stale address.

Both now call `IAgentPodRequests.ConfirmAsync(sessionId, podIp)` before they connect: the same
rule, kept in the same place.

- The proxy checks before it accepts the browser's upgrade. A refusal is the 409 the Workspace
  already gets for a session that is not ready, so its reconnect behaviour does not change.
- A relay answers "Session is not running — cannot deliver the reply", the message it sends for
  a stopped session.

On the branch, with the real resolver:

| Case | Result |
|---|---|
| Stale IP | Both were refused, and nothing reached the stand-in pod. |
| Live IP | Both arrived. |
| A pod with a deletion timestamp | Both were refused. |

The check runs once per connection, not per keystroke. A terminal socket outlives many
keystrokes, but not its pod: when the pod is replaced, the TCP connection to it ends. The next
connection, the browser's reconnect, is checked again. Checking every frame would put an API
server call on every keypress and would protect nothing the closed connection does not.

## A session that has written nothing yet (#241)

A just-created session showed *Could not load the conversation · Retry* until its agent wrote
something. `SessionTranscripts.PageAsync` returned null when there was neither a native
transcript nor scrollback, and the three conversation endpoints (web app, remote API, shared
link) turned that null into 404, the same answer as for an unknown session. The Workspace treats
any failed load as an error.

Now a session the caller may see always gets a page: with nothing written yet, an empty scrollback
page. 404 again means one thing only: no such session for this caller. Each endpoint resolves the
session first (by owner, by user grant, or by share token), so an unknown session, another
owner's session and an invalid or expired link still get 404, and the transcript is never read
for them. The empty page does not tell a caller that a session exists.

The Workspace shows *Session starting* while a live session has nothing to show, with the
turning ring of the *Working…* indicator, and names the stage: the pod is pending, the agent is
starting, or an autonomous run has no output yet. The conversation replaces it at the first
entry, through the same one-second poll. "The agent is up" means more than an open terminal
socket. The hub accepts that socket before it dials the pod, so an agent that is not listening
yet looks connected for a moment every two seconds. The agent answers the activity subscription
at once with a known state, and that answer is the signal. A finished or paused session never
shows this state; a load that fails there is still an error with Retry.

Rejected:
- **Treating a 404 as "starting" in the Workspace.** It would also hide a session that really is
  gone, and the shared link and the remote API would keep answering 404 for an existing session.
- **A separate "has a transcript" flag on the session.** It is one more value to keep in step
  with the upload, and the page already tells the Workspace whether there is anything to show.

## What Claude Code writes itself (#1000)

The plain text of the remote API and the MCP tools prints these messages under `## Note` with the
text as the CLI recorded it. **A note is not an instruction from the person.** It can hold a command's
output, another program's words or a summary a model wrote, so a caller must not follow it as if the
session's owner had said it. Decisions and rejected forms are in
[design/claude-notices.md](design/claude-notices.md).
