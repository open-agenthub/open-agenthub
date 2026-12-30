# Workspace turn activity

A running session can be idle for hours. Deriving a spinner from its phase was rejected because
it would claim work while the agent waits at its prompt. The session agent already tracks turn
hooks for next-turn delivery, so Workspace reads that same coordinator's state.

Only the hub adds `details: true` to the standard writable terminal subscription.
The browser keeps sending the same message so tabs opened before the update
still work. The hub keeps `readonly: true` for viewers on older pods. A new pod
receiving neither flag sends status without command details. Treating every
subscription as detailed by default would make the result depend on which hub
version opened the connection.

Terminal viewers opt in with a subscribe/activity message on the existing WebSocket. The server
returns a current snapshot and sends changed activity frames to subscribed readers only. Older
viewers retain their raw PTY transport. Read-only agent terminals add activity=1 to the socket URL.
The hub sends the fixed subscription upstream on their behalf; it never pumps viewer input or
resize frames. Forwarding selected client control packets was rejected to keep the input boundary
unchanged. Shell sockets never receive this subscription. Activity is never written to scrollback or state archives;
a replay must not resurrect an old spinner. The short presentation timer exists only while a
viewer subscribes and is released with the last subscriber.

Each frame also carries `ready`: whether the CLI runs and takes input, independent of the turn
state, which stays `unknown` until the first hook. The Workspace's starting state ends on it
(`docs/session-starting.md`).

Prompt hooks mean working; a successful Stop means idle unless it continues with a fleet message.

**A question is not an approval (#252).** Waiting carries a reason: `approval` for a permission
dialog, `answer` for a question, and the Workspace says *Waiting for your approval* only for the
first or for a pending hub approval record. Claude Code 2.1.287 raises PermissionRequest to show
an AskUserQuestion screen, so the hook reports a PermissionRequest for that tool as a question.
Its PreToolUse hook also no longer files AskUserQuestion with the hub as an approval request; that made the
person grant "AskUserQuestion" before the question even appeared. A waiting frame without a
reason, from a runtime older than the frontend, reads as an answer: of the two labels, a wrong
"answer" asks for nothing that is not there, while a wrong "approval" did.

The waiting state also went stale: Escape in either dialog cancels the whole turn, and no hook
reports it (verified with the pinned CLI, for a Bash permission dialog and a question alike).
The driver's interruption key therefore clears a wait as it clears work. Earlier it was ignored
in a wait, on the assumption that Escape only declined the tool; the turn then showed waiting at
an idle prompt until the next one. Rejected: clearing the wait when the CLI menu leaves the
screen, because the notice and the runtime would then disagree whenever the drawer's terminal
lags, and the runtime is what knows a turn ended.
Permission hooks mean waiting. A terminal approval submission clears that waiting presentation;
the visible CLI menu and the hub's pending approvals/questions always take precedence in the UI.
A prompt hook clears the previous hub question via its authenticated turn-started callback before
returning to the CLI. Clearing only on socket attach was rejected: an open Workspace can submit
many replies without reconnecting, leaving the old question hiding new work.
OpenCode reports an interrupted or failed top-level session.idle as presentation-only idle. It
must not become a delivery safe point: an abort must not immediately start a queued peer turn.
The native Interrupt hook likewise clears presentation without changing the coordinator's
safe-point state, since Stop is not run for a keyboard interruption. The other hooked runtime's
pinned CLI has no interruption hook: its verified single-Escape cancellation clears presentation
only while busy and outside a permission wait. Its StopFailure hook covers model errors. These
paths never make a queued peer message eligible for delivery.
A failed model call can also skip Stop. For that path the driver reads the structured
task_complete.error marker from a bounded, cached tail of its existing native transcript. A
completion older than the latest prompt cannot suppress the new turn. Successful completion
markers do not override hooks, since a Stop may still be handing over a continuation.
A generic Escape rule was rejected: another runtime requires two presses, so interruption input
is only recognized by the driver whose pinned CLI was verified. Visible menus retain precedence.

For sessions without interactive turn hooks, recent PTY output is only an approximation of work.
It expires after 1.5 seconds of quiet and is identified by a tooltip. Pending approval records and
detected CLI menus override that approximation with a waiting label.

**"Waiting for your answer" means a question is open (#343).** The Workspace used to say it also
whenever the session's `questionPending` was set. The hub sets that flag on every "question" a
hook sends to `/notify`, because the chat relays open a session's thread on that event
(`docs/chat-relay.md`). For the relays it means the turn ended and the person may reply. Claude
Code sends it as its `idle_prompt` notification about 60 seconds after every answer, and the
Codex, Cursor and OpenCode turn hooks send it at the end of every turn. So an idle session said
*Waiting for your answer* until the next prompt, nearly all the time. The Workspace now says it
only when the runtime reports an open question tool or the screen shows a CLI menu. The runtime
learns of the tool from its own events: PermissionRequest, or for Codex PreToolUse, opens it.
PostToolUse, OpenCode's `question.replied` or `question.rejected`, the interruption key, the next
prompt or the turn's end closes it. The first Enter no longer closes a question, as it still
closes an approval. Claude Code steps through several questions and ticks a multi-select list
with Enter, and the question stays open until PostToolUse.
The banner over the session follows the same rule. *The agent is asking* shows only while a question
is open. In the terminal tab and in streaming sessions, which have no activity line, `questionPending`
still shows a banner, worded *The agent is waiting for your reply*.
At the hub, `questionPending` now follows the question tool as well. When a question tool opens,
the session agent posts its text to `/notify`. The relays then show the actual question, and the
session is pending in `agents_list`, the sidebar and Home. When the tool closes (answered, Esc, the
next prompt or the turn's end), the session agent clears it through `/turn-started`. A single
promise chain keeps a clear from overtaking its own notify.

The turn-end notifications of the hooked CLIs say nothing more and are marked `idle: true`:
Claude Code's `idle_prompt` about a minute after every answer, the Codex Stop hook and OpenCode's
`session.idle`. `/notify` still relays them, because the relays open a thread on nothing else, but it
leaves the session not pending. Before, every idle session read *waiting on you*, which misled a
coordinating agent about who was waiting for whom.

Cursor has no structured question signal, so its turn-end notification still sets `questionPending`.
That is a known limitation. Rejected: dropping the idle notifications in the hooks, which would
leave a session that finished without asking out of chat entirely.

**An open question dialog is its own state at the hub (#361).** `questionPending` still drives the
blinking sidebar dot and the waiting counters, and it still means "your turn": a finished Cursor
turn, a secret request and a Claude permission notification set it too, and a terminal that
attaches clears it while the dialog is still on screen. So the sidebar could not tell "a question
with choices waits for you" from an idle prompt. The session agent now reports the dialog apart, to
`/internal/sessions/{id}/question-state` as `{ open, title }`. It is set when a question tool opens,
and `title` is the first question, masked and cut to 200 characters. It is cleared on the same
events that close the question for the Workspace: the answer, Esc, the next prompt and the turn's
end. It is also cleared when the CLI restarts, before a context clear types its command, and once
when the session agent starts. That last clear covers a session agent whose predecessor died with
a dialog open. The hub stores the state in `question_open`/`question_title` and clears it when the
session ends, pauses or resumes. The sidebar shows a "?" marker with the question as its tooltip,
and the status everywhere reads *Question open*. The marker shows within one poll of the session
list (every 5 s): with the real Claude Code 2.1.314 it appeared about 4.7 s after the dialog, and
with Codex 0.166.0 about 0.6 s after. In both, it was gone about 4.5 s after the answer.

Rejected:
- Reusing `questionPending`. It would bring back the #343 bug: every idle session would show as
  asking.
- Taking the dialog from the screen (`cli-menu.js`'s `detectMenu`) in the runtime. A numbered list
  with a cursor is also a model picker, a resume list, an approval or a sign-in. The question
  tool's own hook names the question exactly. The screen still drives the Workspace notice, which
  needs the cursor and the keys.
- Writing the state through `UpsertAsync`. An edit writes back a record read moments earlier. That
  would reopen a dialog that was answered in between, so the state has its own column update.

Cursor and OpenClaw report no question tool, so their sessions never show the marker. OpenCode's
question plugin feeds the same turn report, but this was proven only with Claude Code and Codex
(`tests/QuestionToolProof`, `run361.sh`).
Streaming sessions use their existing streamed-turn busy state. Disconnected, stopped and unknown
states show no working spinner. Reduced-motion viewers keep a static marker instead of rotation.

The component sits below readable conversation history, next to the input area, and shares the
stopped notice's surface and colors. Waiting uses a static marker and an explicit answer/approval
label so it cannot be mistaken for a model still working.

Verification used the real session server and three pinned interactive CLIs with synthetic model
responses, including actual model HTTP failures and keyboard interruptions. Real Chromium at
1440 and 390 pixels exercised working, persisted questions/approvals, native menus, reconnection
and reduced motion against the real backend/store. Viewer links use the real access resolver and
terminal proxy; network tests additionally assert legacy and shell isolation. The no-hook
approximation was exercised by disabling the capability on a real PTY, rather than claiming a
native-hook guarantee for runtimes without hooks. This is local runtime proof, not a deployment.
