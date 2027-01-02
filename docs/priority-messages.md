# Priority messages between sessions

## What the sender knows

The mod can accept a plain message in milliseconds while a busy agent takes
another turn to see it. In a local Claude Code run the sender got a response
in 10 ms and the first model request containing the message followed nearly
18 seconds later. A priority message can still wait for a running tool.

Keep `deliveredVia` and the stored timestamp as handoff information. The two
agent tools add `deliveryNote` for `mod` and `next_turn` so clients can keep
the separate `note` about replaced values. The web form explains the handoff
from the returned route and the flags it sent, including with an older hub.
Replaying an accepted message could duplicate it. Tracing model requests
would add work and still could not establish that the agent acted on it.

## The gap this closes

The project agent fleet (`docs/superpowers/specs/2026-09-20-project-agent-fleet-design.md`)
delivers messages by pull only: a peer stores a row in `session_messages`, and the receiving
agent sees it when it next calls `agent_inbox`. That is right for an autonomous worker that
loops on its inbox, and useless for the other case the fleet was built for — a reviewer that
wants the coder to *stop what it is doing and look at this now*, or a person who wants to
hand a running chat-mode session a note without a terminal to type into. Codex's TUI has
the thing we want: type while the agent works and the text queues as the next turn.

A message can now be sent as **priority**: it is still stored, but the hub then pushes it
into the running agent instead of waiting for the poll. **interrupt** additionally asks to stop the
agent's current turn first and implies priority. The sender learns where the message went
(`deliveredVia`: `inbox`, `injected`, `mod`) and the same row records it (`delivered_via`),
so the web app can say "delivered to the agent" or "waiting in inbox" instead of guessing.

## The path

```
agent_send / POST …/messages          backend                       session pod :7681
  {priority, interrupt}  ──►  store row  ──►  SessionMessageDelivery ──►  POST /agenthub/messages
                                               (Running + PodIp only)        │
                                                                             ├─ mod alive?      → queue for the mod   → "queued-for-mod"
                                                                             ├─ chat pipe?      → stream-json user    → "chat"
                                                                             ├─ interactive PTY → typed, Esc first    → "pty"
                                                                             └─ otherwise       → "unavailable"
                                               ◄── mark delivered_via = injected | mod, or leave the row for agent_inbox
```

Every send surface takes the same two flags: the in-pod MCP (`agent_send {to, message,
priority?, interrupt?}`), the stdio MCP (same, with `projectId`), the remote MCP (`"true"`
strings, as its other flags), `POST /api/remote/sessions/{id}/messages`,
`POST /internal/sessions/{id}/messages`, and the new owner endpoint
`POST /api/sessions/{id}/messages` behind the "✉ Messages" panel in the session view. All of
them store first and push second (`AgentMessageDispatch.PushAsync`), so a pod that is gone
between the two steps costs nothing: the row is still there for the inbox, and the sender is
told `inbox` with a reason.

## What the person sees

Incoming messages are not drawn over the terminal. The first version stacked one banner per
message above the agent's output, and a fleet of chatty peers covered the terminal until
nothing underneath was readable. The "✉ Messages" button in the session header now carries a
badge with the number of messages the panel lists, and the panel opens on demand: the send
form (only while the session is live — there is no pod to push into otherwise) and one tile per
message with its kind (message, priority, interrupt), sender, time and a dismiss cross. A body
longer than three lines is clamped with a *Show more* toggle, so a wall of text from one peer
does not push the others out of view.

What the panel lists — and therefore what the badge counts — is every message the agent has not
received yet: the row has no `delivered_at`. Waiting in the inbox, or accepted by the pod for when
the running turn ends (#173, left unmarked until then), it is pending; delivered through any channel — read with
`agent_inbox`, typed into the terminal, submitted by the mod, handed over at the turn's end — it is
not. The badge counts exactly the tiles behind it; an earlier version counted only undelivered
messages while the panel showed more, and a badge of zero over three tiles made people hunt for
the missing one.

The panel used to keep a priority message for five minutes after it was pushed, so the person
could see what interrupted their agent. That read as an unread message: the owner of a Claude
session saw *Priority message from agent …* for a message the mod had already submitted and the
agent had acted on, while its inbox was empty (#186). What the agent received is now shown where it
belongs, in the Workspace conversation, as a message from its sender rather than as the person's
own words (`agent-workspace.md`, "Pending messages"), so the grace period has nothing left to do. Dismissing is local to the browser and never consumes the inbox: the agent's
`agent_inbox` call still returns the message, because a person tidying their view must not eat
a peer's instruction.

The session agent decides the channel, not the hub, because only the pod knows how its agent
runs. The hub reads one word back:

| Agent runs as | Priority message | Plain message |
|---|---|---|
| Claude with the fleet mod alive (`docs/claude-code-mods.md`) | queued for the mod, which appends it to the running turn, where the next model request reads it (#390), or submits it as the next prompt when no turn runs (aborting the running turn on interrupt). The hub hears the answer only after the mod confirms; one it could not place stays in the inbox | interactive: next turn through the hub inbox (#877), autonomous: inbox |
| Chat UI (`claude -p --input-format stream-json`) | written as a `user` event, after a `control_request interrupt` when asked | inbox |
| Interactive Codex or OpenCode terminal (turn hooks, below) | pasted into the PTY like an idle message (optional Escape first); "unavailable" if the CLI does not take it (#222) | its next turn: the end-of-turn hook hands it over when the running turn ends, or it is typed in while the agent waits at its prompt |
| Interactive terminal, other runtimes | typed into the PTY: optional Escape, 300 ms, text, 300 ms, Enter | inbox |
| Autonomous or scheduled `-p` run without a mod | `unavailable` → inbox | inbox |

The typing sequence is the one `AgentTerminal.SendInputAsync` already uses for chat replies,
verified against the Claude and Codex TUIs (`docs/chat-relay.md`): a fast burst reads as a
paste and a `\r` inside it becomes a newline in the input box, so Enter goes out alone after
a pause. It lives once, in `agent-runtime/common/terminal-inject.js`, with the Escape added
in front for interrupt and another pause after it, because the TUI needs a moment to cancel
the turn before it accepts new input.

Each message is headed `[AgentHub message from agent "<title>" (<id>)]` (or `… from outside
the fleet` for a person or API token), so the agent can tell a peer's instruction from its
owner's, and so a transcript reader can too.

## Why not only the terminal

Pushing everything through the PTY was the obvious first design — the relays already do it
— and it fails for exactly the sessions that need it most. A chat-UI session has no PTY: the
CLI runs on pipes with stream-json on both ends. An autonomous `-p` run has a PTY that
nothing reads; keystrokes into it are lost, and there is no prompt box to queue a message
into. Only an interactive terminal session is served by typing, so the PTY is the fallback,
not the mechanism.

## Why not only the mod

A Claude Code mod can submit a prompt and abort a turn from inside the CLI, in every mode
including `-p`, which makes it the best channel Claude has. It is also Claude's alone: Codex,
Cursor and OpenClaw have no equivalent. A design that relied on it would leave three of the
four runtimes with pull only, and the fleet is meant to mix them. So the session agent keeps
the terminal and chat channels for everyone, and prefers the mod only where one is alive.

## One channel per message

The pod hands a message to exactly one channel. A mod that is alive wins, decided by a
heartbeat: the mod polls `GET /agenthub/mod/inbox` every 3 s, and a poll (or a
`POST /agenthub/mod/heartbeat`) within the last 15 s counts as alive. Without that rule a
Claude session would get the message twice — once typed into its prompt box by the session
agent and once submitted by the mod — and an interrupt twice. The 15 s window is five polls,
long enough that a slow turn does not demote the mod, short enough that a crashed CLI does
not swallow messages: once the heartbeat is stale the session agent types into the PTY again. Priority pushes still use the existing acknowledgement path.

### Plain messages stay in the hub until a take (#877)

An interactive Claude terminal with the fleet mod and a supporting hub answers
`next-turn` on a plain push. The session agent keeps a wake-up flag. The body
stays in the database, available to `agent_inbox` and Send now while the turn
runs. A fresh pod checks for unfinished work at startup. The hub enables this
path at pod creation with `AGENTHUB_MOD_NEXT_TURN`. Either older component
keeps the previous local queue behaviour. Autonomous and chat routing is unchanged.

The first idle poll, a submitted prompt or `/inbox` uses the mod's authenticated
loopback take. The session agent uses the existing next-turn callback with its own
credential. The same atomic update arbitrates this take, an inbox read and a
concurrent push claim. The mod also checks after each main turn, even without
a wake-up. A shared sender never pushes directly. Its message and a refused
priority push are eligible for the same normal take as Codex, as specified
in `shared-sessions-mcp.md`. The CLI's ordinary Stop hook still does not inject
text for Claude, since that would compete with the mod.

Holding the body in the mod through a whole turn made a restart lose it and
hid it from the hub. Appending it immediately would change normal delivery
into priority delivery. Pull alone leaves an idle agent waiting indefinitely.
The wake-up keeps the existing three-second idle poll useful without fetching
the inbox on every timer tick.

Delivery records the atomic take. A process failure after that update and before
CLI acceptance can still lose the batch, as on other next-turn runtimes. A
refused submit is retried in the mod while it lives. The push claim cannot undo
a completed take. Releasing it safely would require a separate reservation and
acknowledgement protocol, including duplicate handling for lost acknowledgements.

## A priority message reaches a busy Claude turn (#390)

The mod used to submit every priority message with `$.prompt.submit`. Claude Code runs a
plugin's prompt only once the session is idle: the mods contract says so (`wait` is false for a
plugin's prompt), and the runtime behaved that way. The turn of a working session can be its
whole task, because a child started with a prompt works through dozens of tool calls in a single
turn. A coordinator's priority message therefore reached the child when it had finished, or never,
if it was deleted first. The session agent had already answered `queued-for-mod`, so the hub had
marked the row delivered and `agent_inbox` returned nothing. An interrupt did arrive, because it
aborts the turn and the session is idle at once.

Measured with Claude Code 2.1.316 through the real `common/server.js`
(`tests/FleetPriorityProof/server-rig.mjs`). A task of three 12-second Bash calls had a priority
message sent while its first call ran:

| | main | this change |
|---|---|---|
| interactive session | model saw it 33.2 s after the send, after the whole turn | 6.2 s, in the request right after the running call |
| autonomous `-p` run | 33.2 s, after the whole turn | 6.1 s |
| row in the hub inbox meanwhile | gone (marked delivered at once) | gone once the mod confirmed the append |

**Into the running turn.** During a main-loop turn the mod appends the message to the
conversation as a user-role row (`$.session.append`). The engine sends it with the next request
of the turn, joined to the user message that carries the running tool call's result. The model
reads it as soon as that call returns, without an abort or a new turn. A plain message still waits
for the turn to end, as described above. Priority is the sender saying "now".

**A message that no request read.** An append that lands while the turn's last answer streams is
in the conversation, but the turn ends without another request, and nothing would read it until
someone starts a turn. The mod counts the main loop's model requests with a passthrough
`turn.step` observer and remembers the count at each append. A message with no answered request
after it starts a turn whose prompt only points at it (*The AgentHub message from … above
arrived while your last answer was being written*). Its row is already in the request, so the body
is not repeated.

The mod decides this at the first idle poll, up to 3 s after the turn. Deciding at `turn.complete`
was rejected (#997): an interrupt has already queued the next prompt by then, and that turn reads the
message. The notice waited behind it, came up to 41 minutes later and pointed at an old message. Only
a `-p` run decides at `turn.complete`, because it ends with its turn. A request counts as read once
the model began to answer. One that the API refuses does not throw: its stream ends without a stop
reason. Counting requests alone would lose the message there. Each message is announced once, so a
turn that fails as well does not start the next one.

**What the hub is told.** For a priority message the session agent answers the hub only once the
mod says what it did (`POST /agenthub/mod/ack`: `appended`, `submitted` or `failed`), or after
7 s. The mod polls every 3 s, so the answer takes up to one poll, well inside the hub's 15 s.
- appended or submitted: `queued-for-mod`, recorded as `mod` as before;
- `failed` (Claude Code or another plugin refused the append): `unavailable` /
  `mod_not_injected`, so the row stays in the inbox and the sender is told `inbox`. Measured with a
  second plugin that refuses every plugin append: the sender got `inbox`, the row stayed for
  `agent_inbox`, and the model never got the text;
- not taken within 7 s (the mod stopped polling, the runtime is updating, a context clear is
  running): it leaves the mod queue, and the answer is `unavailable` / `mod_not_polling`;
- taken but not confirmed in time: `queued-for-mod`, since the mod has it. A `failed` that comes
  too late is answered without the id, and the mod then submits the message as a prompt for the
  turn's end. It arrives late, but it is not lost.

**Subagents.** `turn.start` and `turn.complete` fire for a subagent's turns too. The mod took
them as the main turn's, and a subagent finishing cleared the running turn while the main loop
was still working. Messages then counted as idle and were queued behind the turn. The mod now
follows the main loop only (`agentId` absent).

**Other runtimes.** These take a priority message through the PTY, and their CLIs read text
typed during a turn into the running turn. They did not have this gap. With the same busy turn
(`tests/FleetPriorityProof/tui-busy-rig.mjs`):
- Codex 0.166.0 restarted the request in flight with the message, 0.4 s after the send;
- OpenCode 1.18.35 sent it with the request after the running tool call, 7.1 s after the send.

Cursor (no login in the rig) and OpenClaw (no hooks) were not measured. Both take the plain
typing path, which ends in the CLI's own prompt box as before.

Rejected:

- **Aborting the turn for every priority message** (what interrupt does). It reaches the model at
  once, but it throws away the running tool call and the turn the agent was in. Priority without
  interrupt means "read this now", not "stop".
- **Typing it into the PTY.** Claude Code queues text typed during a turn into the same idle
  queue, and the mod would no longer be the one channel per message (see *One channel per
  message*).
- **A `tool.call` hook adding the message as `context` to the next tool result.** It reaches the
  model at the same point, but subscribing to `tool.call` puts the mod on the permission path
  (`docs/claude-code-mods.md`, "No `tool.call` hooks at all"). `session.append` lands at the same
  point without touching that path.
- **Reading the transcript at the turn's end to see whether the row was read.** The answer that
  was streaming is stored after the appended row, so the row always looked read. The first
  version did this, and the real CLI lost the message in the last-answer race. Counting
  requests is exact.
- **Leaving priority messages undelivered until the mod confirms, as the Codex next-turn path
  does.** `agent_inbox` could then take a row that the mod has already appended, and the agent
  would read it twice. The answer waits for the confirmation instead.

## Plain messages as the next turn (#173)

Without a mod, a plain message used to wait in the inbox until the agent called `agent_inbox`
on its own, which an interactive Codex agent does when told to and not otherwise. The owner had
to type "check your inbox" into every Codex session that a peer had written to. Priority does not
help: it types the message at once, also into the middle of a turn, and a sender cannot know
whether the receiving agent is busy.

A runtime whose hooks report its turns (`driver.turnHooks`: Codex, and OpenCode since #192) now gets plain
messages at the next safe point instead. The session agent answers the hub `next-turn`; the hub
tells the sender `deliveredVia: "next_turn"` and leaves the row **undelivered**. From there two
paths take it, both from the hub inbox (`GET …/messages?via=next_turn`), at the moment the
message is handed over:

- **At the end of a turn.** `common/fleet-turn-hook.mjs` runs as a managed Codex `Stop` hook
  and asks the session agent `POST /agenthub/turn {event:"stop"}`. The session agent takes what
  waits and answers with its text; the hook returns `{"decision":"block","reason":<text>}`, which
  Codex feeds to the model as the next input of the same session (shown in the TUI as *Blocked by
  hook* with the text under it). Nothing is typed, so neither a draft in the prompt box nor a
  dialog can be hit. OpenCode has no hook command that can return input, so its policy plugin
  plays the part (`opencode/next-turn.mjs`): on a top-level `session.idle` it asks the same
  route and submits the answer with the plugin's own client as a new prompt of the session
  (`session.promptAsync`), which the TUI shows as an ordinary user message. Also nothing typed.
- **While the agent is idle.** After a Stop or at a recognised startup prompt, when the session agent decides
  the CLI really sits at its prompt, it pastes the message in (see *How an idle message is typed*). "Really"
  means all of: no `UserPromptSubmit` or `PermissionRequest` since the Stop; no key from a person
  since the last submitted prompt (a draft typed during the turn is still in the box, and the
  message would be appended to it and sent); no output for 1.5 s (Codex redraws its spinner many
  times a second while it works); and no CLI menu on the screen, checked with the Workspace's own
  detector (#112, #166) on the scrollback replayed into a headless xterm, the bytes a browser
  attaching now would get. The person's keys that arrive while the message is typed are held and
  written one pause after the Enter. Written in the same instant, OpenCode read Enter and keys as
  one burst, and the keys ended up in the peer's message. Those keys are a draft in the box of the
  turn the message starts, and the prompt event of that turn arrives after them, so they are dated
  after it. Dated by arrival, the next idle message was typed into that draft and sent with it
  (`zz[AgentHub: …]`, reproduced on Codex; #192). A batch taken from the hub when the person started typing in the
  meantime is held and goes with the next Stop. Before the first hook (#643), only the current
  process’s output can establish an empty prompt. Replaying saved scrollback could match
  yesterday’s prompt during sign-in. Waiting for Stop alone strands a new or resumed session
  until someone types. Quiet output alone could mean a dialog or a pending launch task.

  Codex keeps the empty composer visible while working, so the status row and turn hooks
  take precedence. OpenCode replaces its welcome hint with a blank box on resume and adds
  an interrupt hint while working. Its terminal mode reports are automatic replies that
  would otherwise look like a draft. A hook arriving during the inbox request leaves the
  batch for Stop. This exception applies only to plain messages, never to queued actions.

The Codex hook reports `UserPromptSubmit` (busy) and `PermissionRequest` (an approval dialog is
open) too; the OpenCode plugin reports `chat.message` as the prompt. OpenCode needs no approval
report: the plugin sets OpenCode's own permission to `allow`, except for what the person or the repository
denies, and asks the hub itself, so its TUI never opens an approval dialog. It ignores Codex's helper threads — the title generation runs as a session without a rollout
file, subagents carry an `agent_id` — whose prompts would otherwise mark an idle agent busy.

Each message is headed as everywhere else (sender title and id), under one line saying these come
from other sessions and are not the owner's instructions: a peer's request is data for the
agent to weigh, not authorisation.

**One turn is continued at most three times** this way. Two agents answering each other could
otherwise keep a single turn alive for good. After the third the Stop is answered with nothing,
the turn ends, and whatever arrives next starts a turn of its own through the idle path, a
boundary the person sees. This bounds the hook loop, not a conversation between peers; that is
the same with the mod.

**A turn stopped with Escape is not continued.** The person is at the keyboard and should not find
a peer's message started in place of what they meant to do; it waits for the end of their next
turn. Codex runs no Stop hook for an interrupted turn. OpenCode fires `session.idle` either way,
and on 1.18.35 it does so before the abort is stored: the last answer then has neither
`MessageAbortedError` nor `time.completed`. The plugin therefore delivers only after an answer
that completed without an error. A failed turn waits as well, since the person has something to
look at first. The chat relay's abort filter in `turn-notify.mjs` had the
same blind spot and uses the same reading since #198 (`docs/chat-relay.md`).

**How an idle message is typed (#219).** The message is written as one bracketed paste. Enter is
sent once the replayed screen shows it, either its last line or the CLI's placeholder for a long
paste, with a 3 s cap. The CLI's own prompt hook then has to report the submit: Codex's
`UserPromptSubmit`, OpenCode's `chat.message`. With no report after 4 s, Enter is pressed once
more. After another 4 s the messages go back to wait for the next Stop. The text left in the box
then counts as the person's draft, so nothing is typed onto it. Paste markers inside a message
body are removed, because a body that carried the end marker would turn the rest of itself into
keys.

Before #219 the message was typed as plain keys, with Enter 300 ms later. Codex 0.160.0 left
every idle message of 1 KB or more in its prompt, unsent. Codex classifies plain keys arriving
this fast as a paste burst (`paste_burst.rs`). The burst's tail stays buffered until a UI tick
that does not come, and each Enter after that is appended to the burst as a newline. The screen
showed the text minus its last line, and a second Enter one second later was a newline too.
OpenCode 1.18.35 reads plain keys one at a time: 4 KB took about 15 s to arrive and 8 KB was
still not submitted after a minute. As one paste, 8 KB was on the screen of both CLIs within
300 ms. The context-clear handover already used a paste.

Rejected:

- **A longer, size-dependent pause before Enter.** It does not help Codex: the tail waits for a
  tick, not for time, and an Enter at any point joins the burst.
- **Plain keys in chunks with pauses between them.** 512 bytes every 30 ms got through Codex in
  the rig, but only because of the 8 ms and 60 ms timings inside Codex's burst detector, and it
  would keep OpenCode's per-key speed.
- **The screen check alone as proof of the submit.** Codex shows a paste over 1,000 characters
  as `[Pasted Content N chars]`, and the submitted text then stays visible in the history above
  the box. The screen can tell that the paste has arrived, but not that Enter took it. The
  prompt hook reports exactly that.
- **Clearing text that was not submitted (Ctrl+C).** Ctrl+C interrupts a turn that did start
  after all, and it quits an OpenCode whose box is already empty. The price of leaving the text
  is that a person who submits it sends the message once more, at the next Stop. A message that
  was never sent and that nobody can see would be worse.

**Priority messages take the same way in (#222)** on a runtime with turn hooks. Typed as plain
keys, a 3.9 KB priority message stayed in the Codex prompt whether the agent was idle, working,
or interrupted first. OpenCode took 16 to 18 s to take it in. A priority message is typed while a
turn may be running, and that changes the confirmation:

- Idle, or after the Escape of an interrupt: the prompt hook confirms the submit, as above.
  Measured with 3.9 KB: Codex 0.5 s idle and 0.7 s after an interrupt, OpenCode 1.4 s.
- During a turn without an interrupt: the CLI queues the text and submits it when the turn ends.
  Codex reports the prompt only then, which can be any time later. Waiting for the hook would
  outlast the 15 s the hub waits for an answer. The paste being on the screen is the check, and
  Enter goes out once.
- Not confirmed: the session agent answers `unavailable` / `not_submitted`, so the hub leaves
  the row in the inbox instead of recording it as injected. As on the idle path, the leftover
  text counts as a draft. 4 s for each of the two confirmations, plus the Escape and the paste,
  stays under the hub's 15 s.

Waiting for the hook opens a race the plain keys did not have. The hub records the row as
delivered only once it reads the answer. With a fast turn, the Stop of the very turn the
message started took the row from the inbox before that, and handed it over a second time: the
real Codex sent it to the model twice. The session agent now remembers the ids of the priority
messages it typed (the latest 64) and leaves them out of what it takes.

A priority message waits for an idle message that is still being typed, and the other way round.
Both used to type into the same prompt box at once. Runtimes without turn hooks (Cursor,
OpenClaw) keep the plain keys. Neither CLI was measured with a paste, and there is no prompt
hook to confirm with. A message held during an agent restart is pasted the same way once the new
agent is up.

**An interrupt is the driver's key sequence (#224).** By default an interrupt is one Escape, which
stops a turn in Codex and Claude Code. OpenCode 1.18.35 needs a second Escape to stop a working turn.
With one Escape, an interrupting message waited behind a 30 s turn
and reached the model after 29 s. Its driver therefore declares `interruptKeys: [Esc, Esc]`. The
keys go out with the usual 300 ms pause after each, and then the paste follows. Measured against
the same 30 s turn, the plugin reported the abort (`idle`) and the message reached the model:

- 0.8 s after the send, with 100 ms between the Escapes;
- 1.0 s with 300 ms;
- 1.7 s with 1,000 ms.

Rejected:

- **Both Escapes without a pause between them.** Written back to back, they did not stop the
  turn: the message again reached the model after 29 s.
- **Two Escapes for every CLI.** Codex and Claude Code stop on the first. A second one did not
  break delivery in either, but Claude Code then shows "Esc again to clear". A person's next
  Escape would clear their prompt box.
- **Waiting for the abort event before pasting.** Claude Code has no interrupt hook, so the wait
  would cost every Claude interrupt its full timeout. A paste that arrives before the abort is not
  lost: the CLI queues it until the turn has stopped.

**The menu check does not recognise OpenCode's dialogs.** They are lists without numbers (model
picker, command palette) that the Workspace's detector does not treat as menus. On OpenCode a
dialog opens only on the person's keys, and any key since the last prompt already stops the idle
path; the end-of-turn path does not type. So the gap leaves a message waiting, never typed into a
dialog. Widening the shared detector would change what the Workspace shows for OpenCode, which is
a decision of its own.

Proved with the pinned Codex 0.160.0 TUI in the real `common/server.js` PTY, with the branch's
`requirements.toml` at `/etc/codex` (proot), a stand-in hub inbox and a mock model. A message
sent mid-turn reached the model 0.2 s after the turn ended, as the Stop continuation. One sent to an
idle agent was typed in 0.5 s after the send. With a draft in the prompt box nothing was typed, and
the message rode the Stop of the draft's turn. With `/model` open nothing was typed. Five messages
arriving during continuations went hook, hook, hook, idle typing, hook. Each message was taken
once and reached the model once. `fixtures/codex-fleet-turn-smoke.js` pins the hook contract
for CLI bumps.

The same rig ran the pinned OpenCode 1.18.35 TUI, with the managed `/etc/opencode` from
`managed-config.js` (proot). The results were the same:
- a message sent mid-turn was taken 0.1 s after the turn ended and submitted by the plugin;
- an idle agent had its message typed in 0.4 s after the send;
- a draft was left alone, and the message rode the plugin's next stop;
- with `/models` open nothing was typed;
- the chain went plugin, plugin, plugin, idle typing, plugin.

After Escape the waiting message stayed in the inbox, then went with the Stop of the person's
next turn. It was started 0.5 s after the Escape until the completion check above was added.

Rejected on the way:

- **A queue in the session agent, marked delivered when the pod accepts the message,** as the mod
  queue is. `agent_inbox` would then return nothing for as long as the turn runs, and an agent that
  exits before its turn ends would lose the message. Taking it from the hub at hand-over keeps the
  inbox the record: until then `agent_inbox` still gets it, and whichever comes first takes it
  once.
- **Only the idle path, typing at the end of the turn.** The Stop arrives before the CLI has
  finished drawing, another Stop hook (the skill reminder) may continue the turn, and the person
  may have a draft. The hook needs no typing at all and is exact about the turn's end; typing is
  kept for the one case it cannot cover, an agent that has no turn to end.
- **Typing at once and letting Codex queue it.** Codex queues text typed during a turn, but the
  same keys land in an approval dialog or in the person's draft. A message must not arrive in the
  middle of a turn.
- **The hook asking the hub itself.** The hook has the callback token, but only the session agent
  knows whether the runtime is draining for an update, how often this turn was continued and
  what it already took. One hop over loopback keeps all of that in one place.
- **Codex's legacy `notify` program.** It runs after the turn, but cannot return input.

Per runtime:

| Runtime | Plain message |
|---|---|
| Claude | unchanged: the mod (above), verified again with Claude Code 2.1.287 through the real `common/server.js` |
| Codex | next turn, as described here |
| OpenCode | next turn (#192): the policy plugin submits it on `session.idle`, or it is typed in while idle |
| Cursor | inbox. Its `stop` hook takes `followup_message` (the skill reminder uses it), but its TUI cannot be driven here without a real key, so the path is unproven and left off |
| OpenClaw | inbox. It has no hooks, so nothing tells the session agent where a turn stands, and typing would be blind |

The cost is one loopback call per hook event and one hub request per Codex or OpenCode turn end.

## The mod queue is loopback only

`/agenthub/mod/inbox` and `/agenthub/mod/heartbeat` accept connections from `127.0.0.1` only
and a bearer token (`AGENTHUB_MOD_TOKEN`) the entrypoint mints per pod and passes to the CLI
process. The hub's callback token is not reused for them: it authenticates the hub to the
pod, and handing it to the agent process would let anything the agent runs call the hub as
the pod. The mod token stays inside the pod; the agent user can read it from its own
environment, which is fine — that user already owns the process the mod runs in.

## What the sender is told

`deliveredVia` is `injected` for the PTY and chat channels, `mod` for the mod queue,
`next_turn` when the agent gets it once its running turn ends (above; the row stays undelivered
until then), and `inbox` otherwise, with `reason` naming why (`session_not_running`, `pod_unreachable`,
`non_interactive`, `not_priority`, `agent_exited`, `mod_not_injected`, `mod_not_polling`, …). The row's `delivered_via` is set the
same way by the push, and to `inbox` by `agent_inbox` when it takes the row; whichever
happens first keeps the row (`MarkDeliveredAsync` only touches an undelivered row), so a
push racing a poll never reports a delivery that did not happen.

**An unattended run (#1179).** Only Claude takes a priority message or an interrupt there, through its mod. Measured with
2.1.358: an interrupt cut off the running command, the model read the message at once, and the run went on and ended as
`Succeeded`. The other agents refuse with `non_interactive` and work on (measured with OpenCode 1.19.6). So the web app offers
priority, interrupt and **Send now** for a running unattended session only with Claude, and says for the others that the run sees a
message only if it checks its messages. The form points to **Stop run** ([stop-run.md](stop-run.md)) where the chat has it, and
to pausing or deleting the session only where it has not: both cost more than stopping one run. It does not name the button,
because after a press its place shows the progress or what else to do. When a person's message is refused anyway, the answer's `note` says that
nothing was stopped: "inbox" alone reads as if the work had been interrupted. *Rejected: hiding both for every unattended run.*
It would take away what works with Claude. *Rejected: deciding the note by the agent.* The mod of a Claude run can
be missing, and only the pod knows.

The web app shows a priority message in the accent colour with that label, and keeps it on
screen for five minutes after delivery: the person would otherwise never see what
interrupted their agent, because a pushed message is delivered — and therefore hidden by the
old "undelivered only" rule — the moment it arrives.

## What reaches a terminal is text

Messages from other sessions, replies from a chat and answers of Collaborators end up in
the prompt of an agent CLI. Only the person's own keys in the terminal are keys there.
Everything else is text: line breaks and tabs stay, other control characters are left out
(`TypedText.cs` in the hub, `common/typed-text.js` in the runtime, with the same rules).
Where a text is typed as plain keys, a tab becomes a space.

- **Both sides clean.** The hub does so when it accepts a message and again when it hands
  it to a pod. Rows stored before an update wait in the database, and a running session
  keeps its runtime image. The runtime does it for an older hub. Cleaning in one place
  only would leave one of these pairs out.
- **Characters, not sequences.** Searching for known sequences needs a list that is never
  complete.
- **Names are one line.** The title of a session and the name of a person stand in a header
  of ours. They cannot end it. A line of a message that looks like such a header is
  indented, and so is every further line of a reply from a chat.
- **The row and the page keep the message as it was accepted.** Names and indents change
  on handover only.
- **OpenCode gets a reply as one paste.** It reads plain keys one by one, which is slow for
  long texts and not safe for every character. The other CLIs keep plain keys: an open
  question of Claude Code takes the same way, and a number has to be a key there.

## Not done

- No acknowledgement from the agent that it *read* the message. `delivered_via` says which
  channel took it; a `-p` run that exits before its mod submits the prompt, or a TUI killed
  mid-paste, loses it like a dropped keystroke.
- Peers can interrupt each other freely. The peer rule (same owner, same project or own
  parent/child line) is the only gate, as it is for plain messages; an interrupt from a
  misbehaving peer costs one turn, not the session.
- No retry. A message that lands in the inbox because the pod was unreachable is not pushed
  again when the pod comes back; the agent's own inbox poll gets it. An interactive Codex agent
  is the exception: its next Stop takes every undelivered message, however it got there.
