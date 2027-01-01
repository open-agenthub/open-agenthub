# One session, two surfaces

The session's **Workspace** tab puts the conversation above a docked composer and an optional
agent terminal or shell. **Terminal** and **Shell** remain available for terminal sessions; the
saved conversation is read in the Workspace only (the Transcript tab was removed, see
`transcripts.md`). Switching
surfaces does not change the session's execution mode, start another provider, or replay a task.

## UI provenance

The compact activity rows in `frontend/src/components/workspace/WorkLog.vue` port the row
geometry and disclosure layout of T3 Code's `apps/web/src/components/chat/WorkLog.tsx` to Vue.
The workspace arrangement, docked composer, message actions, and terminal drawer adapt the
interaction patterns in `ChatView.tsx`, `MessagesTimeline.tsx`, `MessageCopyButton.tsx`, and
`ThreadTerminalDrawer.tsx` at upstream revision
`c77a7b7eebd6ea8a3a63bbcaaa7c1707fe65c86e`:
<https://github.com/pingdotgg/t3code/tree/c77a7b7eebd6ea8a3a63bbcaaa7c1707fe65c86e>.
The upstream MIT notice is distributed at `/licenses/t3code.txt` in every frontend build.

This is a Vue port of selected UI elements, not an embedded copy of the complete T3 application.
Embedding that application would also bring its React runtime, RPC contracts, account state,
provider ownership, and server assumptions. Keeping AgentHub's existing transport avoids a
second session authority and preserves the current authentication and sharing checks.

## Execution and history

Settings → Interface saves the preferred surface in this browser. Workspace is the default;
the preference controls session opening and the initial selection in New session. An explicit
creation choice applies to that opening without replacing the saved preference. This is viewer
state, not a setting shared with other people viewing the session.

The old standalone chat surface and its alternate layout are removed. `WorkspaceStream.vue`
renders streaming sessions only in Workspace.

**Every new session runs on the PTY (#114).** The web app used to create an interactive Claude
session with the Workspace preference as `uiMode: "chat"`: Claude headless with streamed JSON and
no terminal. That was the live Workspace, but it cost the CLI itself — `/login` answered "login
isn't available in this environment" (verified against Claude Code 2.1.287 in both modes: on the
PTY the same `/login`, sent through the agent socket as the composer sends it, opens the CLI's
login menu), and the Terminal tab and agent drawer did not exist. There is no provider login flow
in the hub, so the CLI's own has to stay reachable. New sessions, conversions and copies are now
always `terminal`; the preference only picks the first view, and Workspace and Terminal switch in
every interactive session. The live following chat mode gave comes from the pod's transcript
instead (#111, `transcripts.md`).

The rejected alternative was keeping chat mode and building a login flow and menu rendering into
the stream-json transport: the CLI does not offer its interactive commands there, so every one
would have had to be re-implemented and kept in step with each CLI release.

The API value `uiMode: "chat"` still exists. Saved chat sessions keep it, and keep starting
headless on resume — switching a running conversation's transport would strand its attachment
delivery receipts — so they gain no terminal; a copy of one does. An API or MCP caller that asks
for `chat` explicitly still gets it.

Claude Workspace sessions keep their streaming JSON connection, attachment delivery receipts,
and native interrupt command. Compact activity rows, copy/quote actions, and a docked composer
now form their only conversation surface. Existing streaming sessions open in Workspace even
when the saved preference is Terminal, because their process speaks JSON rather than a CLI TUI.

Terminal-mode sessions use the native conversation API introduced by the transcript work
(see `transcripts.md`). The workspace polls it every second while visible, and for a running
session the hub reads the transcript from the pod by byte offset, so a finished message shows
within one to two seconds of the terminal (#111). This follows the CLI's transcript file, which it
writes per message, not token streaming. Cursor, OpenClaw and OpenCode, and older sessions without native history,
show the cleaned terminal fallback; OpenCode keeps its conversation in its own database under
`~/.opencode`, not in a JSONL file the reader could serve (see `transcripts.md`). Finished conversations drain all available pages too.

The composer reuses the mounted agent terminal's WebSocket. Bracketed paste preserves a
multiline prompt, and Enter is sent after the existing CLI paste delay. The pending Enter is
cancelled on a disconnect or session change. A send completing means bytes were sent to the
socket; terminal protocols provide no provider receipt. If the connection changes after paste,
the draft remains and the error asks the person to check the terminal before retrying. Stop
requests a turn interrupt on that same agent connection (#704). Attachments go ahead of the text as pasted file paths,
the form every pinned CLI takes an image in; they have no delivery receipt either, so a failed
hand-over keeps the draft and its files (#148, `terminal-clipboard.md`).

The pane waits for each file path or image marker at the live input
before it sends Enter once, then checks that the prompt clears (#987). The status bar and
history can repeat the same marker. A longer delay still races image decoding. A timeout
keeps the draft for inspection because another Enter could submit a second message.

### Stop belongs to the runtime (#704)

The terminal composer sends an interrupt frame with `stop: true`. The runtime uses the driver's
`stopKeys` if present (Claude's Ctrl+C), otherwise its existing interrupt sequence (two Escapes
300 ms apart for OpenCode, one Escape by default). A universal Ctrl+C quit OpenCode mid-turn.
Mapping keys in the browser would duplicate the runtime's timing and couple it to CLI versions.
The existing interrupt frame also works with older runtimes, which ignore the extra field and
use their usual interrupt keys. Chat keeps its native interrupt.

A late Stop can reach an idle prompt and clear a draft or quit. Ignore it when hooks show no
active turn, including after a Claude interrupt with no Stop hook. Output silence alone cannot
rule out a running tool. Leave ordinary terminal input and Interrupt and send unchanged.

Stop never clears or replays CLI-held text. Claude 2.1.319 took a queued prompt immediately,
and with no queue could restore the interrupted prompt for editing. Codex 0.167.0 put a
Tab-queued follow-up back in the terminal input for Enter. Automatically pressing Enter could
resubmit cancelled work or send a draft the person was still editing.

### The agent CLI's own menus (#112)

Slash commands typed in the composer reach the CLI exactly as typed in the terminal: verified
with Claude Code 2.1.287, where the composer's paste-and-Enter of `/login` and `/model` opened
the same menus as typing them. What was missing is that the Workspace did not show those menus,
so a person working there did not see that the agent waited for a choice.

The view now reads the agent terminal's rendered screen — the xterm buffer the drawer would show,
kept current while the drawer is closed — with screen checks coalesced into 150 ms intervals
(`TerminalPane.vue`, `lib/cli-menu.js`). A
numbered list with the CLI's cursor in it, or above a dialog footer such as *Esc to cancel* or
*Press enter to confirm*, is a menu; a numbered list in the agent's reply has neither and is left
alone. A prompt for typed input inside such a dialog (*Paste code here if prompted >*) counts too.
When one appears, a notice shows *The agent is showing a menu* and the dialog's question; a
menu's options are buttons. A button sends the keys a person would press: arrows from the
highlighted option, then Enter, one key per message, and *Cancel* sends Esc. The notice follows
the rendered screen, including submenus, and disappears only when that screen leaves the menu.
The drawer stays closed until the viewer uses *Open terminal* in the notice or *Agent terminal*
in the toolbar. A drawer the viewer opened stays open when the menu disappears. This also
applies to typed-input prompts: the notice offers the terminal rather than opening it.
While a menu is open an opened drawer is taller: a CLI fits its dialog into the rows it has,
and Claude Code in the 14 rows of the normal drawer scrolled its login menu down to the one
highlighted entry. Such a cut list is marked as partial and its notice points at the terminal.

**Continuous redraws must not keep an old menu alive (#166).** The original trailing debounce
restarted on every PTY write. Codex 0.160.0 redraws its working spinner faster than the 150 ms
settling interval, so selecting a menu option and starting work could leave the old notice
visible although the live screen no longer contained a menu. Screen checks now have a bounded
wait: later writes join the pending check rather than postponing it. This is shared by every
agent; no provider-specific click handler or screen pattern is needed.

Rejected: clearing on a button click, because a choice can open a submenu or fail to reach the
CLI, and terminal keyboard input must dismiss the same notice. Also rejected: automatically
opening the drawer, because the buttons already answer choice menus and a resize can clip the
CLI's list. A bounded screen check preserves the screen as the source of truth during animation.

Reproduction used the pinned Codex in a real PTY, with its output rendered by xterm 5.5: open
`/model`, select a model and effort, then immediately start a turn against a local model endpoint
that keeps the response open. The original scheduler retained the old menu throughout six
seconds of spinner output; the bounded scheduler cleared it after 152 ms on the same output.
Chromium against the Workspace reproduced the stale notice with the original scheduler and
dismissed it during spinner output with the fix. The fixed browser flow was also verified
through the real session-agent server for both pinned CLIs. Claude Code 2.1.287 closed the
notice after selection and terminal Esc; the drawer stayed closed until explicitly opened,
and remained open after Esc when the viewer had opened it.

**Questions are shown whole, and "Type something" is a text field (#250).** Claude Code's
AskUserQuestion screen frames a long question in a bar (`│ …`) and wraps it to the terminal's
width. The detector took only the line right above the options, so the notice showed the last
line of the question, or the question's short header when it did not end in a question mark.
It now takes every line of the frame; a question drawn without one is joined with the lines it
wrapped from (each nearly as wide as the screen and not ending a sentence), so a heading or a
finished explanation above it stays out. The notice prints the question on its own, wrapped.

Every AskUserQuestion list ends in *Type something.*: on that row the CLI turns the label into a
text field, and Enter submits what was typed. Offered as a button it moved the cursor there and
pressed Enter on an empty field. The notice now shows a text field for it and sends arrows to
the row, the text as one bracketed paste and Enter. A paste rather than keys because Claude Code
2.1.287 keeps a pasted newline in the answer, and because a digit typed on the list would pick
that option. In a multi-select question the paste already ticks the row and Enter would untick
it, so there no Enter is sent. Rejected: sending the text through the composer, which the
composer refuses while a menu is open for exactly the reason that its Enter would pick the
highlighted option.

Verified with the pinned Claude Code in a real PTY against a mock model that asks an
AskUserQuestion, and in Chromium through the real session agent: the notice showed the full
three-line question, and the text typed into its field arrived in the CLI as the answer (the
tool result the model received), line break included.

**The other CLIs' questions and multi-select lists (#284).** Measured with the pinned CLIs, each
asking its own question tool:

- Codex 0.160.0 offers `request_user_input` in Plan mode only. In Default mode it answers the
  model "request_user_input is unavailable in Default mode". Its screen ends in *None of the
  above · Optionally, add details in notes (tab)*: the free text is a note, so the notice moves
  there, presses Tab, pastes and presses Enter. The model receives the option and `user_note: …`.
- OpenCode 1.18.35's `question` tool draws its dialog inside a `┃` frame, marks the highlighted
  row by colour only and ends in *↑↓ select  enter submit  esc dismiss*. None of that was
  recognised, so no notice appeared. The frame is now read past and the footer counts. Without a
  visible cursor the notice cannot know where the highlight is, so it answers with the option's
  digit, which OpenCode takes as picking it (or ticking it, or opening *Type your own answer*'s
  field). Arrows would have counted from a guessed row.
- Claude Code ends a multi-select list with an unnumbered *Submit* row (*Next* while more
  questions follow), on which the cursor can rest. The notice offers it as a button and counts it
  when moving. Before, the arrows to *4. Chat about this* stopped on that row instead. OpenCode
  moves on from a multi-select question with Tab and asks for Enter on a review of the answers,
  which the notice shows with *Submit answers*.

Neither CLI shows a question as an approval. Codex runs PreToolUse and no PermissionRequest for
`request_user_input`, and its policy hook files nothing in an interactive session. OpenCode's gate
leaves `question` out. Both were checked by logging the hook payloads of the real CLIs. The
Workspace shows these questions as *Waiting for your answer* because the notice is up.

Verified in Chromium through this repository's session agent with each real CLI: a long question
shown whole, a free-text answer with a line break, multi-select ticks with the step and review, all
arriving at the model as the tool's result. Against main's frontend the OpenCode question showed
no notice, and the Claude multi-select list had no way to submit.

**The question's text comes from the question tool, not the screen (#343).** Read off the
screen, a question was cut off again whenever it was taller than the terminal. A Workspace whose
drawer was never opened keeps xterm's default 80×24, and the PTY follows the last viewer that
resized it. Claude Code 2.1.287 then scrolls the question's first lines away above the options,
and the notice began mid-sentence. Option descriptions sit on rows of their own, which the list
never read at all. Every pinned CLI hands the full question to something AgentHub already runs:

- Claude Code raises PermissionRequest for AskUserQuestion when the screen opens, and PostToolUse
  when it is answered, both with the tool input.
- Codex 0.160.0 raises PreToolUse and PostToolUse for `request_user_input`, and no
  PermissionRequest. The managed requirements run the turn hook on those two for that tool alone.
- OpenCode 1.18.35 publishes `question.asked` with the questions on its plugin bus, and
  `question.replied` or `question.rejected` afterwards. `tool.execute.after` would miss a dismissal.

The hook or plugin reports `question` with the questions, normalised and bounded by
`common/agent-questions.js`, and `answered` when the tool closes. The session agent masks session
secrets in them and adds them to the activity frame while it waits for an answer. The notice keeps
the screen for what only the screen knows: whether a menu is up, where the cursor is, the CLI's
own extra rows (*Type something.*, *None of the above*), and so the keys. The text comes from the
tool: the question whole, its header and every option's description. The tool's options are
matched to the screen's by label, which also picks the question on screen among several. Options a
short terminal scrolled away are filled in by number, because each CLI numbers the tool's options
from 1 in order. With no menu recognised on screen, the notice shows the questions read-only, to
be answered in the terminal.

Rejected: fitting the hidden terminal to a taller size, or reading the scrollback above the
screen. The PTY's size is shared with the drawer and every other viewer, and a resize makes the
CLI redraw. A TUI that redraws in place also leaves earlier frames of the same dialog in its
scrollback. Also rejected: building the notice from the tool input alone. The keys depend on the
cursor and the rows each CLI adds, which only the screen shows.

Verified with the pinned CLIs against mock models that ask a long question, by logging every hook
payload and plugin event, and in Chromium through this repository's session agent. The notice
showed the whole question and every description where main's started mid-sentence, and the answer
reached the model as the tool's result.

While the CLI shows one of these screens, the composer refuses to send and keeps the draft:
its Enter would pick whatever option is highlighted, or submit the text as a login code. That
happened in testing: a `/login` sent into an open login menu chose the first option.

Verified end to end in Chromium against the real CLI, through this repository's session agent:
`/login` from the composer, the notice with the three login methods, the second option chosen by
button (the CLI opened its next step, which the notice followed), a composer message refused
while the menu was open, and Cancel closing the menu.

What is rendered natively and what falls back to the drawer, per agent:

| Agent | Permission requests | Other menus and prompts |
|---|---|---|
| Claude | Native approvals in the Workspace (hook) | Detected and offered as buttons: verified for `/login`, its sub-steps and `/model`; a step that wants typed input (the login code) offers the drawer |
| Codex | Native approvals (managed hook) | Verified with 0.160.0: model and effort submenus, selection, and dismissal during working-spinner output |
| OpenCode | Native approvals (policy plugin) | Its TUI dialogs are not numbered lists and are not detected: the *Agent terminal* button, as before |
| Cursor | Configured at start (`--force`), no per-call question | Same screen detection, not verified against the CLI |
| OpenClaw | Asked in its own terminal only (no hook) | Same screen detection, not verified against the CLI |

Rejected: a structured signal from each CLI. None of them reports its own menus — Claude Code's
hooks cover permission and notification events, not `/login` or `/model` — so the only signal
common to all five is the screen. Also rejected: pattern-matching the raw byte stream in the
session agent. A TUI redraws in place, so the stream says that a menu was drawn but not whether it
is still there; the rendered screen says both, and the browser already has it.

**An approval shows what is asked, and who asks (#835).** The notice for Claude Code's permission
dialog held the question and the choices only, "Do you want to proceed? Yes / No", without the tool,
the command or the reason. The parts come from two places:

- Tool, description and command come from the PermissionRequest hook, which already reported that a
  dialog opened and now sends the call along (`common/agent-approvals.js`, bounded to 20,000
  characters). Every other value of the call goes with it, each shown in a box of its own: a url alone
  does not tell a DELETE from a GET, and a path not what is written there. The runtime says when it left
  nothing out; without that word (a pod on an older image) the card says that this may be only part.
- The reason comes from the screen. No hook payload carries it.

**What is the CLI's on the screen, and what is the command's.** A command can print any line, also one
that looks like part of a dialog. Claude Code draws its own rules from the first column to the last and
indents everything a command contributes, so only such a rule, on a row the terminal did not wrap, marks
the start of the dialog, the command and the reason. The reason is read below the lower rule only; a
dialog that draws a hook's text above the content (a file edit) gets none, and our name is shown only
with a sentence our own hook uses. Codex frames nothing and indents the command like its question, but
keeps the question on top, so the first one starts the dialog; a second one, or its "[… N lines]" row,
means the card says to read the request in the terminal. The terminal's rows are shown without leaving
any out but the CLI's rules, so a hook's text stands there as well as below. One row that the terminal
wrapped itself is enough for the note that there may be more: the CLIs break lines themselves, and xterm
can lose that mark. Look at this again when a CLI is updated, with the screens of
`tests/PermissionPromptProof`. Where one of these marks is
missing, everything on the screen is shown, with the note that there may be more and without a reason.
Rejected: removing the hook's rows from the excerpt by their wording, and taking any row of dashes for a
rule. Both leave out part of a command that contains such rows.

Characters that are not seen or change the reading order are written out (`<U+202E>`), as Claude Code
does in its dialog, and the box shows letters in the order in which they are run.

The command is shown only when it is provably the one on the screen: all of it between the dashed
rules, each line on a row of its own and equal to it, below the tool and the description of the same call, and no row so long that the CLI may have broken it there. A subagent can ask while the main thread waits at its own
dialog, and a card with the other one's command would have the person allow what they never read.
Otherwise (a command longer or wider than the terminal, a tab in it, a file edit, a fetch, a pod on an older
image, a masked secret) the card shows the dialog's own lines, labelled as the terminal's. If the
start is off the screen it says how many lines are missing and to read all of it in the terminal
first, where Page Up scrolls the dialog. Its choices then leave the screen, and with them the card
would go: Claude Code's "Waiting for your answer (ctrl+end)" keeps it, with the rows on
screen, *Page Up* and *Page Down*, *Cancel* and a way back. So it can be read by touch in the card, on a phone
that shows either the chat or the terminal. Rejected: reading a row that
ends inside a line as a wrapped one. The CLI wraps without a mark, so a real line break looks the same,
and it changes what a shell runs. Also rejected: completing a long command from the hook when its
visible end matches, also when no subagent was reported to be asking. Two commands can end alike,
and a report can be late or lost; a warning beside a possibly wrong command is not enough.

A request that waits at the hub gets the same details, from the PreToolUse hook to the session
agent to the owner's page. Rejected: storing the command in the hub's permission request. The chat
relays post that record, and tool input does not leave through a relay
([decision-requests.md](decision-requests.md)).

Who sees these details: only people attached to the agent's terminal, because they travel on that
same WebSocket. A Viewer or a share link opens it read-only and gets the terminal's output and
scrollback there. The hub marks such a subscription as read-only, and the session agent sends none of these details
to it: those people see the dialog's lines from the terminal they already have. Rejected: sending
them short details. The conversation cuts a tool call's raw input at 2,000 characters, and even a
short field can lie beyond that. Session secrets are masked in what is sent.

**Why the person was asked with auto-approve on (#835).** Claude Code printed "Open AgentHub
[settings]": our own PreToolUse hook had answered "ask", and `[settings]` is the CLI's label for a
hook registered in any settings file. The hook asked the hub once, for up to 5 seconds, and fell back to "ask"
when that failed, which happens while the hub is being updated. It now repeats what can
pass (no connection, a timeout, 408, 429, 5xx) for up to five minutes in all
(`AGENTHUB_PERMISSION_RETRY_SECONDS` can shorten this), and
an "ask" says what went wrong. A nonce made once per hook run goes with the request, so its
repetition is not filed twice. Rejected: the CLI's tool call id, by which a later run could find the
one-time decision of an earlier one. An answer counts only as a complete 2xx transfer, for the
request, the poll and the expire call alike.

Changed decision (#891). The old ten-second limit put a dialog in the terminal during longer
updates and storage outages. Nobody could answer in the web app while the hub was down, and
recovery did not dismiss that dialog. Keep the original hook waiting instead, with pauses that grow
to ten seconds. In both interactive and autonomous sessions the agent logs the start and end
of the wait, including curl's initial exit code, without the command. A long
outage reduces the remaining time to poll for a person's answer under the CLI's 1,900-second limit.
A refusal or an explicit decision ends the retry immediately. Rejected: answering from the pod's `AGENTHUB_AUTO_APPROVE` while the hub is away. It holds the flag's
value at pod start, and would allow what the owner has switched off since. Also rejected: overruling
another hook that says "ask". A project's own check is a decision of that project; Claude Code
lets "ask" win over our "allow", and the card says that a hook asks. It cannot say whose settings
file the hook is in, because the CLI labels them all alike.

**Codex and OpenCode wait for the hub as well (#1089).** They have no question of their own to fall back
to, so without an answer the call is refused. Codex gave up after about 12 seconds and OpenCode after one try of at
most 5, so every update of the hub cost the calls made meanwhile. Both now repeat each request for up to five
minutes, with the same pauses, the same limit variable and the same lines in the pod log
(`common/hub-wait.js`). A refusal is not repeated, and no answer is still a refusal in the end. A
permission request carries a nonce, so the hub files one whose answer was lost only once.
Codex ends its hook after 1,860 seconds, and a hook that is ended gives no answer. A long outage therefore
shortens the time for a person's answer. While a filed request waits for that answer, a hub that is away does not
end the wait any more. Rejected: leaving it to the agent to try again. It reads "denied" and may look for
another way.

**An interrupted call takes its approval request with it (#1095).** The card used to stay for 35 minutes, and
answering it did nothing. Measured: Claude Code ends the hook that waits for the answer, Codex kills it without a
signal it could act on, and OpenCode lets its plugin wait on, but reports `session.idle` for that session at once.
So the hook tells the session agent its request and its process id, and the session agent takes the request back when
that process is gone without having said that it ended by itself (`common/request-watch.js`). The start time of the
process is kept as well, because a process id is used again. In OpenCode the plugin does it, and the process
stands for the whole CLI. The row then says `interrupted` in `decided_by`. An answer that came first stays one.
OpenCode ends the whole turn, so two calls side by side both go.

Rejected: taking back all requests of the session when its turn ends. An agent in the background can still wait
for its answer, and requests for network ports are in the same table. Not kept over a restart of the session
agent: then the hub expires the request after 35 minutes, as before.

Two gaps remain, and in both the card stays until it expires. The call can be interrupted while its request is being
filed: if the hook ends before it has the answer, or in OpenCode that answer is lost, nobody knows the request's id.
And the hook's first report to the session agent can fail; it gets one second and is not repeated, so that
an approval hardly waits for it. The last report, that the hook ended by itself, is tried three times. Should all three be
lost, a request that was handed on after an outage is taken back, and Claude Code's question stays with the person.
A process that cannot be read for a moment counts as running, and the session agent looks again two seconds later.

**An open question is settled once the hub answers (#1089).** After five minutes without the hub,
Claude Code shows its own question, and the hook that had asked the hub has ended. The question stayed, although
auto-approve, a rule or a person elsewhere could have answered a moment later. A second hook
(`claude/hooks/late-approval.mjs`, on `PermissionRequest`) now waits beside the question and goes on asking, with
pauses of up to a minute. It acts only on a note that the first hook leaves for this call, so a question
with another cause stays with the person. No answer never means "allowed".

- **A "no" closes the question directly.**
- **A "yes" closes it with the request to make the same call again.** Measured with 2.1.358: "allow" from this
  hook would also answer a question that a project's own hook or "ask" rule raises, which our "allow" in time
  never does. The repeated call passes all of them. After two such closings of the same call,
  one after another, the question stays. Identical calls made at once are separate calls, and each can be closed.
- **A person's "yes" counts for the repeated call, once.** This is an exception to the rule above that no later
  run finds an earlier one-time decision. It holds for the same session and owner, the same start of the
  pod, the same mode, tool and whole input (by hash), until ten minutes after the decision, and the first call uses
  it up, also with two hubs (`PermissionStore.TakeRepeatAsync`). A later "no" in the session or switching auto-approve
  off takes it back, whether the hook has already asked for it or not. A hub from before this change beside a new one knows
  none of it: the question then stays, and at worst the person is asked a second time.
- **The person in front of the session answers first:** Claude Code ignores what comes later. The hook notices by the
  call's result in the transcript, or when the screen shows no question any more. It takes its request
  back and leaves no unused "yes". The row in the database then says `session` in `decided_by`, but only when the
  transcript or the screen shows that the person answered. A hook that is ended from outside cannot tell a
  refusal from a pod that stops, and looks for the call's result first.
- **Parallel calls:** Claude Code starts the hooks of calls such as Read together and shows their questions one after
  another; for Bash it starts the next one only after the answer. Each hook settles its own question, also one that is
  not on the screen yet. Rejected: numbering the questions and giving up when a newer one comes. Two of three
  hooks then stopped asking although their questions were open.

The hook has a time limit of a day. Claude Code ends a hook at its limit, keeps the question and does not start
the hook again. Rejected: typing the answer into the terminal, because the next question can be on the screen by then.
Rejected: a first hook that waits without end, because then nobody could decide in the session.

Verified with the pinned CLI in Chromium (`tests/PermissionPromptProof`): with a hub that failed twice,
the base asked the person after one request, and the branch asked nobody.

**A message written while the session starts is queued (#115).** Send used to stay disabled until
the agent socket connected, while the person could already type. The composer now accepts a
message while the session is Pending (starting or resuming) or the socket is not connected yet,
shows it as *Queued · will be sent when the agent is ready* with Edit and Withdraw, and sends the
queue in order once the socket is connected — one message at a time, the next only after the
previous was submitted, because two pastes interleaved in the CLI's input box would arrive as one
turn. "Ready" is the connected socket and nothing later: verified against Claude Code 2.1.287,
where the composer's paste-and-Enter sent the instant the socket opened, before the CLI had drawn
anything, still became the first user turn — the PTY holds the bytes until the CLI reads them.
Waiting for a provider-specific "prompt drawn" signal would have meant parsing every CLI's screen
for a guarantee the PTY already gives.

Exactly once: a queued message leaves the queue only when its send resolved. A send that failed
before writing anything (the socket dropped) is kept and retried on the next connect; one that
failed after the paste may have reached the terminal goes back into the draft with the reason,
since a retry could not tell whether it would be the second copy. When the session stops taking
input without having started — it failed, or was stopped — the queue goes back into the draft.
The queue is kept per session in memory, like drafts, so switching sessions does not lose it.

**A draft includes its files (#857).** The text of an unsent message was kept when the person looked at
another session, the pasted pictures were not: the composer cancelled its attachment queue on leaving. The queue
now belongs to the session (`lib/session-drafts.js`), and the composer on screen listens to it. An upload goes on
meanwhile, and a failed one can be retried afterwards. A message that is sent after the person has left does not
come back as a draft. Like the text, all this is gone after a reload. *Rejected: storing it in the browser.* A
picture can be 20 MiB, and an upload in progress cannot be stored at all.

**Pending messages (#153, #186).** A message the composer sent is not yet a turn: a CLI that is
working keeps it in a queue of its own and writes it to its transcript only when it takes it. Verified
with the pinned CLIs in a PTY against a model held for 15 s: Claude Code 2.1.287 shows *Press up to
edit queued messages* and records a `queue-operation` until the turn ends, then the `user` entry;
Codex 0.160.0 shows *Messages to be submitted after next tool call* and writes the user item when it
submits it. Until then the message is shown below the conversation as *sent, waiting for the agent
to take it*, and leaves that list when the conversation holds one more user turn with its text than
it did when it was sent — so "continue" sent twice is two messages. A slash command is not followed
(Codex records none of them), and neither is anything in a terminal-history conversation (Cursor,
OpenClaw, OpenCode), where there is no user turn to find it in. Each entry has a ✕ that stops showing
it as pending, in case a CLI ever records a message differently from how it was sent; that only
changes this view.

Fleet messages to the session join the same list while the hub has not recorded them delivered
(`priority-messages.md`), labelled *not yet received by the agent*: the row cannot tell the inbox
from a message the pod accepted for the end of the running turn (#173), which the hub leaves unmarked
until it is handed over. Once delivered they leave the list and the ✉ badge. A fleet message
reaches the CLI as a user turn headed `[AgentHub message from agent "<title>" (<id>)]` — typed into the
terminal or submitted by the Claude fleet mod, which Claude Code 2.1.287 records wrapped in *The
agenthub-fleet plugin sent a message:* and a note to the model — and the conversation shows that turn
as *Message from agent “<title>”* with the body, not as the person's own words.

Rejected: a delivery receipt from each CLI. None of them reports when it takes a queued message
except by writing the transcript, which the Workspace already reads every second. Also rejected:
reading the CLI's queue off its screen. The two CLIs draw it differently, and a redraw says only
that the queue was there, not which entry left it.

Verified in Chromium against the real Claude Code and Codex in this repository's session agent, with
the conversation served by the backend's `NativeTranscript` parser from the CLI's own transcript: a
message sent during a held turn was listed as pending and moved into the conversation when the CLI
took it; a fleet message was pending while undelivered and appeared as a received fleet message once
delivered — typed into the terminal (both CLIs), through the real fleet mod (Claude), and read from
the inbox (Codex) — with no ✉ badge left behind. Against main's frontend the same run showed no
pending entries, a badge of 1 after delivery, and the fleet message as the person's turn.

**Send now (#261).** A waiting entry can be delivered at once instead of when the turn ends. What
that means differs by where the message waits:

- A fleet message is still a row in the hub. *Send now* pushes that row into the running agent as
  a priority message (`POST /api/sessions/{id}/messages/{messageId}/push`), and *Interrupt and send*
  stops the turn first, like a priority or interrupting `agent_send`. The row keeps its id, and the
  pod leaves the ids it typed out of its end-of-turn take, so the message cannot arrive twice.
  A row the agent has already taken is refused (409), so nothing is delivered a second time.
  *Send now* types the message into the running prompt, and the CLI then treats it like
  anything typed there: Codex 0.160.0 (with its managed hooks) queued it behind a text-only turn
  and sent it when the turn ended, while *Interrupt and send* reached the model 0.8 s after the
  push. Only the interrupt is immediate whatever the turn is doing. The same held a click away
  in Chromium, with the session agent under this repository's `/etc/codex` requirements (#284).
  *Interrupt and send* reached the model 0.76 s after the click, and both pushes were confirmed
  `pty`. Without the managed hooks the pod cannot see the typed message submitted and answers
  `not_submitted`; the message then stays in the list although the model has it.
- A composer message is already in the CLI's own queue, so it offers only *Interrupt and send*.
  Pushing its text as well would deliver it twice. The button sends the driver's interruption key
  (Escape, twice for OpenCode). Measured with the pinned CLIs and a model
  holding the turn: Claude Code 2.1.287 sent the queued message as the next request right after
  the interrupt, and Codex 0.160.0, whose queue reads *press esc to interrupt and send
  immediately*, showed *Model interrupted to submit steer instructions* and sent it. Without an
  interrupt both take it at the next tool call or at the turn's end, as before.

Rejected: Claude Code's own *ctrl+x ctrl+s to send now*, drawn under a queued message. Sent as
one write or with a pause between the keys, it delivered nothing while the model held the turn
(2.1.287). Also rejected: deleting the CLI's queue entry and sending the text as a priority
message. No CLI offers a way to remove one entry, and the screen does not say which entry is which.

**When a message was written (#147).** Each user and agent message in the conversation shows a
compact time — the time alone for today, the day for earlier this year, the year beyond that — with
the full date as its hover title. The time is the one the CLI wrote on that line of its own transcript
(Claude Code's `timestamp`, Codex's rollout `timestamp`), which the backend already read into each
entry's `at`; it is shown in the viewer's time zone and locale. A message that waited in the CLI's
queue therefore shows when the CLI took it, not when it was typed. Tool rows stay compact and carry
none. A terminal-history conversation (Cursor, OpenClaw, OpenCode) has no per-message times to show,
and neither does a saved chat-mode stream: its events carry none, and a replay arrives all at once,
so the time it reached the browser would be wrong. A received fleet message carries the time of the
turn it arrived as; a pending entry the time it was sent — by the composer, or by the peer as the hub
stored it — and the ✉ panel's tiles use the same format.

Rejected: stamping messages with the time the browser first saw them. That is the poll's time, not
the message's; after a reload every message of the session would carry the same minute.

Verified in Chromium against the real Claude Code and Codex in this repository's session agent, with
the conversation served by the backend's `NativeTranscript` parser: every message's `datetime` was
the timestamp of its line in the CLI's own JSONL, and the label and title showed it in the browser's
time zone.

Only connected, writable interactive sessions can use the terminal composer. Viewers get the
conversation and read-only agent terminal; the shell stays owner-only. Read-only markup is
still escaped before Markdown rendering. Tool content is text, never executable HTML.

## Session features around both surfaces

Everything main added to the session page while this branch was open — the provider-account
picker with its usage-limit and automatic-failover notices, the ✉ message panel with its badge
and priority/interrupt tiles and the "message this agent" form, the auto-delete expiry badge,
the conversion card for a finished autonomous run, Files with download, and the browser
companion with its clipboard — lives in the session bar, in the notices under it, or in
`SessionWorkspace`, all of which wrap both surfaces. Nothing of it is part of the Terminal
surface, so none of it had to be ported into the Workspace and it cannot fall out of step
between the two. The alternative, a second copy of those controls inside the Workspace layout,
would have given every later session feature two places to be wired up and two to forget.

Three adjustments came with the merge:

- **Continuing an autonomous run** offers *Open workspace* and *Open terminal* instead of main's
  *Open terminal* and *Open chat* (Claude only). The transport follows the New session rule
  (always `terminal` since #114) and the session opens on the surface that was picked; see
  `session-mode-conversion.md`.
- **A failed history load is an error with Retry**, not main's "[no saved transcript]". In the
  former Transcript tab the two looked the same; in the Workspace an empty conversation over a running
  agent reads as "nothing happened yet", and a 503 must not say that.
- **The session title keeps at least 240 px.** The bar now holds the account picker, Files,
  the tabs and the actions; with the title allowed to shrink to nothing, it was cut to its
  first letter on a phone and to "Works…" at 1440 px. The controls wrap onto a second line
  instead.

## Closing the browser and Files panes

Both panes close from an × on their own tab in the companion strip, and with Escape while focus
is in the pane's chrome. That strip is shown at every width, so desktop and phone get the same
control; the phone's Files/Browser/Agent switcher only switches. *Files* and *Browser* in the
session bar open them again.

Closing only hides the pane in this view. The alternatives were rejected for what they break:

- **Stopping the browser on close** would end the page the agent is driving in the middle of its
  task; the lease is the agent's, and other viewers of a shared session would lose it too.
- **Dismissing the presentation on close** is what *Dismiss for everyone* already does, for every
  viewer. Closing for oneself must not reach anyone else.
- **Escape and Tab inside the terminal** belong to the CLI. **F6** leaves it for the Terminal button in the
  session bar, so that somebody without a pointer is not caught there; the tab row says so while the terminal
  has the focus, and a screen reader reads it with the field. On a touch device the row says it once Tab,
  Escape, an arrow or another key was pressed that an on-screen keyboard does not have, until the next touch. The five pinned CLIs bind nothing to F6 by default;
  in *Your shell* a program that uses it gets it with a modifier only. *Rejected: Ctrl+Shift+Escape.*
  Windows opens its task manager with it.
- **Escape inside the remote browser** is not taken. There the keyboard is forwarded to the page,
  and capturing Escape would make a dialog inside that page impossible to dismiss.
- **Keeping the choice per tab in `TerminalView`** would reopen the pane on every switch between
  Workspace and Terminal. `SessionWorkspace` wraps both surfaces, so the choice is kept there, for
  the session that is open. A browser that stops and is requested again is a new lease and shows
  again; a file the agent presents again opens Files again, as before.

## Limits of this integration

The actual T3 application cannot yet connect as an AgentHub client. That requires a separate
provider/ACP adapter and capability negotiation. The workspace does not claim T3's Git
checkpoints, rollback, provider switching, worktree orchestration, or inline Git review; files
and browser companions use the existing AgentHub components.

## Verification

Frontend component tests exercise native and fallback histories, completed-session paging,
viewer access, surface switching on one connection, send/interrupt, connection failures,
per-session drafts, IME input, quoting, search, and escaped output. Runtime tests include a
local server with real TCP WebSockets, a child-process provider fixture, reconnect/replay,
and native transcript upload to an HTTP callback. That fixture does not call a real model.
The backend suite covers native parsing, conversation paging, and owner/shared access.

An integrated Chromium pass also exercises the real frontend with isolated HTTP/WebSocket
session fixtures: history paging and retry, search, tool disclosure, quoting, multiline send,
interrupt, terminal/shell drawers, view and session draft retention, and mobile navigation.
Desktop, tablet, and phone layouts were checked, including a 390 × 667 viewport. This caught
and corrected unbounded mobile transcript height and drafts lost on keyed view remounts.
Draft text remains in memory across session navigation; reload/sign-out clears it.

After the merge with main the same pass ran in the integrated browser with the fixture extended
by main's features, all driven from the Workspace view: switching the provider account
(confirmation, `PATCH …/credential`, notice) with the composer still in place; the ✉ badge
counting priority, interrupt and plain messages, and a priority+interrupt message sent from the
panel; a Files download (the name the app hands the browser is checked there, the bytes and the
non-ASCII filename in a local Chromium under a UTF-8 locale, because over CDP the remote browser
cannot save into this pod); the expiry badge and version label; an OpenCode session's Workspace;
converting a finished autonomous Codex run into the Workspace; New session with five agents at
1440 and 390 px without horizontal overflow; and the session bar at 390 px.

This browser pass uses test responses, not a real model. A live provider/pod deployment remains
a release check: the session container denies namespace creation and mounts, has read-only
cgroups, and exposes no container runtime socket, so it cannot host a nested Kubernetes worker.

Claude, Codex, OpenCode and OpenClaw have observed prompt layouts. If the prompt is unreadable
or occupied, leave it alone and explain why before writing anything. When the screen clears
and a menu opens together after Enter, the cleared prompt still counts. Cursor has no verified
layout, so requiring that signal would disable its attachment sends. Keep its best-effort
paste with a longer pause per file and one Enter. This gives no confirmation of delivery.

The cursor at the start does not mean empty: Home puts it there too. What Claude (2.1.358) and Codex
(0.180.0) suggest is dim in every cell, OpenCode (1.18.35) shows one fixed sentence that
wraps on a phone. Any other text, also in the rows above or below the cursor, refuses the send. A menu is read from the screen right before every write. Keys in the same pane before our
Enter end the sequence; focus reports, mouse and query replies do not. Limit: input from another tab or
person cannot be told apart. It can mix with the files, or lead to "check the terminal" after a message
that did arrive. A path alone gets a trailing space in OpenCode, which would otherwise look for a command.
*Rejected: a longer fixed delay.* The same 4000×4000 PNG took Claude 3.1 to 4 s and Codex 0.1 s.
