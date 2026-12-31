# The "Needs you" inbox: one place for everything an agent waits on a person for

Home used to list sessions flagged as waiting, with a "Reply" button that opened the session. What
each one waited for was not visible, a pending tool approval did not appear at all unless its
session was open (UX council #594, finding 1), and nothing could be answered from where it was
listed. #613 turns the block into an inbox of items, each answerable in place.

## The Inbox page (#783)

Home became the Inbox. Its cards, headline and badge now cover only what an agent is stuck on:
decisions, tool approvals and questions open in a CLI. The rest has a place of its own on the page:

- **Your turn**: a turn that ended and waits for a reply.
- **Running now** and **Finished since yesterday**. A fresh failure is listed with the finished
  sessions, in the danger colour and with its reason.
- **Shared with you**: every shared session, whatever its state (#428).
- **One line at the bottom** for sessions that failed before yesterday. It opens to the list, and
  deleting names every session first.

*Rejected: counting failures and finished turns on the badge, as before.* "Two agents need an
answer" would be false for them, and a session that failed weeks ago kept the badge lit for good.

*Rejected: progress, a time left or a result next to a session.* The session list carries none of
them, so the lines say the state, the project and a time. That time is `lastActivityAt`: when
somebody last used the session, or when its run ended. It is not agent activity, and a session idle
at its prompt is "Running" too (#343), so the design's "Working now" became "Running now" with "Last
used".

API cost and top spend are on Usage & cost only. The rows below describe the items; "Failed
session" and "Agent waiting for a reply" are the two that moved off the cards.

## What is listed, and where it comes from

| Item | Source | Answer in place |
|---|---|---|
| Decision request (`decision_request`, docs/decision-requests.md) | `GET /api/needs-you` → `decisions` | option buttons, typed text |
| Tool approval | `GET /api/needs-you` → `approvals` (the caller's own sessions) | Allow, Always allow, Deny |
| Question open in a CLI | session list (`questionOpen`, `questionTitle`) | Open the session |
| Failed session | session list (`phase`, `failureReason`) | Open the session |
| Agent waiting for a reply | session list (`questionPending`), only when no decision or approval explains it | Open the session |

- *Rejected: one endpoint that also returns the session-derived items.* The web app already polls
  the session list every five seconds; listing the same flags a second time would give two
  sources that can disagree for a poll interval. The browser merges them (`lib/needs-you.js`).
- *Rejected: answering CLI questions inline.* The structured question lives in the pod's terminal
  stream, not in the backend; reconstructing it on Home would mean a second, weaker copy of the
  Workspace's question dialog. The item opens the session instead.
- Sort order: urgent decisions first, then approvals (they stop a tool call mid-turn), decisions,
  questions, failures, waiting agents; within a kind the one waiting longest.

## Who sees and answers what

- Decisions: the owner and collaborators answer; a viewer sees the request without controls; the
  rule is the backend's (docs/decision-requests.md), the UI only hides what would be refused.
- Approvals stay with the owner, as `POST /api/sessions/{id}/permissions/{req}` already is.
  Allowing a tool call widens what the owner's session does with the owner's credentials;
  a decision is the agent's question to a person, not a grant.
- A viewer sees a session's decision requests read-only, so a team can see what is being decided;
  the session-derived items (questions, failures, waiting) of a session they only view are left
  out, because they can unblock nothing there.
- The web app shows an approval's summary, as the Workspace does; the chat relays keep posting
  only the fixed descriptor (no tool input leaves the hub through a relay).

## Live updates

The inbox data is fetched with the session list on the app's existing five-second poll and
immediately after every answer, so the sidebar count (next to Home) and the list always agree. An
item answered elsewhere — another tab, a collaborator, a chat app — disappears on the next poll;
answering it here in the meantime gets 409 and the item is dropped with a note.

- *Rejected: a cross-session WebSocket.* The per-session event socket (docs/session-event-push.md)
  is keyed by session and authorised per session; an inbox socket would need its own
  authorisation over every session a user can see. Five seconds is well inside the time a person
  takes to notice an item.

## Keyboard and phone

On desktop the list takes focus on Home. On a coarse pointer it waits for the keyboard. Tab follows the page order and movement keys work immediately. The first key cannot answer an unseen selection. Hiding the ring alone would leave live shortcuts without a visible target. Once focused, `j`/`k` (or the arrow keys) move, `1`–`9` choose a decision's
option, `t` focuses its own-words field (Escape leaves it), `a` allows, `A` always allows, `d`
denies, `o`/Enter opens the session. The keys act only while the list itself has focus; on a
focused option, the number keys and `t` mean that option's request. A held key moves but never answers,
and the selection follows its item when a poll reorders the list. An item answered elsewhere leaves
nothing selected; after the person's own answer the next one takes over, but ignores the answer keys
for 600 ms and while an answer is being sent. Otherwise a key pressed as the list changes would
answer, or allow, something nobody has read. On a phone a request's age shares the row with its session,
so that two requests with a line of their own words each fit above the navigation bar. Shortcuts are ignored while typing. The inbox and banner share the control tokens from #667.
With a mouse, single-line controls are 26 px high. A coarse pointer gets the full 44 px
hit area in the layout because extending into the gap risks overlap when options wrap.
A width breakpoint alone missed tablets and enlarged narrow mouse windows. On touch screens
up to 560 px wide, only standalone choices take a full row. Giving Send the same width
left the adjacent text field barely wider than its padding.

## In the session

`DecisionBanner` shows a session's open decisions above its conversation, with the same controls.
It is where a relay's link (`/s/<id>?decision=<id>`) lands; the linked request is outlined.

## Keys and deletion after the review of #789

- **The keys work only while the list itself has the focus**, and the ring shows whenever they do. A
  handler that also saw keys from the buttons opened a session when somebody pressed Enter on an
  answer. The selection is kept by the request's key, because every poll can reorder the list. A
  selected card that disappears by itself leaves nothing selected: the next key was meant for it.
- **Whatever in a card has the focus selects that card**, a long text to scroll included. When only the
  answers did, tabbing on into the next card's text left the card before it selected, and a number key back
  on the list answered that one.
- **A text longer than its box is a tab stop, a shorter one is not** (`v-scroll-stop`). Safari does not make
  such a box focusable by itself. *Rejected: a stop on every text*, one more per question that does nothing.
- **A key within 600 ms of an answer does nothing.** A double press would otherwise answer the card
  that moved up.
- **Removing old failures deletes only what was on screen.** Pressing *Remove* takes a copy of the
  list, with project and dates because titles repeat. If the live list differs by then, *Delete* is
  off until the person has looked again.

Rejected: *deleting the reviewed sessions that are still there without asking again.* A change means
something happened to these sessions, for example that somebody started one again.
- **The cards use the shared answer** (`DecisionAnswer.vue`, #795), as the session's banner does. The
  person's own words get a line of their own: beside three options the field was too narrow to read.
- **A card has the page's width (#826).** Beside each other, or alone next to an empty column, a long
  question left its context in a small box to scroll. On a wide screen the context and a command to
  approve now show up to half the window's height before they scroll. The phone keeps its smaller box, which
  leaves the answers in reach.

## Terminal approvals during a hub outage (#891)

Claude Code can ask in its own terminal when a project hook requires approval or the hub could
not answer. The person must decide in that session. The hub receives only a random wait ID and
an open flag. We reuse the question indicator and Inbox link with a fixed title. Creating a
second actionable permission request could authorize a different invocation. We never replay
a decision or send keystrokes.

The permission hook starts watching the live terminal until the turn ends or a
question tool takes over. A question can also offer Yes and No. The permission dialog
can appear after the hook. One answer can also settle several calls, and some answers have no
following hook. Counting keystrokes or waiting for Stop would leave a stale notice. The agent
therefore opens one wait while an approval is visible and renews it every ten seconds. Two
consecutive checks without a dialog close it, so a redraw or an immediate second dialog can
keep the notice. Returning from the transcript view can open a fresh wait. A delayed close
only affects its own ID and retries for the lease lifetime.
A session can keep 16 live waits. Renewing one still works at the limit. A new wait
then has to try again after a place opens, because replacing a live wait could
close a notice before its dialog was answered.
The database expires a wait after 30 seconds without renewal, so an unannounced pod loss can
leave a notice for up to that interval plus a list refresh. Changing owner or callback token
or stopping the session clears the leases. Keeping them on the session row also makes deletion
atomic. A single persistent question flag would either disappear on attachment or survive a
crash indefinitely. During a rolling upgrade either older side simply lacks the indicator.
