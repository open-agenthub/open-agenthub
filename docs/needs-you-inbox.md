# The "Needs you" inbox: one place for everything an agent waits on a person for

Home used to list sessions flagged as waiting, with a "Reply" button that opened the session. What
each one waited for was not visible, a pending tool approval did not appear at all unless its
session was open (UX council #594, finding 1), and nothing could be answered from where it was
listed. #613 turns the block into an inbox of items, each answerable in place.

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

The list takes focus on Home: `j`/`k` (or the arrow keys) move, `1`–`9` choose a decision's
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
