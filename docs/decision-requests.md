# Decision requests: how an agent asks a person to decide, and who may answer

An agent that needed a person to choose — approve a plan, pick between two designs, confirm an
irreversible step — had two ways to ask: write the question into its output, where nobody may be
watching, or stop and hope the owner opens the session. Neither reached the owner on their phone,
neither left a record of who decided, and an autonomous session had no way at all. `decision_request`
(#613) gives every agent one tool for it. This file records how it works and what each choice
rejected.

## The tool: in the per-session `agenthub_sessions` server

`decision_request {question, options?, allowText?, context?, urgency?, deadlineMinutes?, waitMinutes?}`
opens a request and waits for the answer; `decision_wait {id, waitMinutes?}` waits again;
`decision_cancel {id}` withdraws it. The answer comes back as the option's text and index, or the
typed text, with who answered and where (`web`, a relay's name).

**A typed answer is accepted beside the options by default** (#795); `allowText: false` turns it off for
one request, for a gate where nothing but the listed options makes sense. The options are what the
agent thought of. A person who wanted something else could otherwise only pick a wrong option or leave
the agent waiting. A typed answer comes back with `freeText: true`, the question, and the note "The
person answered in their own words: …", and without `option`.

- *Rejected: only leaving out `option`.* An agent that expects one of its options then compares the
  text with them and takes the nearest one as the decision.
- *Rejected: a second field named `allowFreeText`.* `allowText` has been in the tool, the API and the
  table since #613. Two names for one switch would need a rule for when they disagree. Only its default
  changed: an agent runtime from before the change sends nothing and gets the new default too, and an
  explicit `false` still means what it did.
- A typed answer over 4000 characters is refused (`answer_too_long`), not cut. The agent would act on
  half of what the person wrote. The web field has no `maxlength` for the same reason: a browser cuts a
  long paste without a word. It keeps the draft, counts it and does not send it.
- In the web app both surfaces, the inbox and the session banner, use `DecisionAnswer.vue`, so options,
  field, keys and limit cannot drift apart. The number keys keep choosing options; `t` or Tab reaches
  the field and Escape leaves it.

- *Rejected: the hub's remote MCP server (`/mcp`, personal token).* Its caller is a person's
  token, not a session, so there is nothing to attach the question to, nobody whose collaborators
  may answer, and no session to show as waiting. The per-session server is in every runtime —
  Claude, Codex, Cursor, OpenCode and OpenClaw — which is what "works for all agents" needs.
- *Rejected: one blocking call with no id.* A person may answer an hour later. A tool call cannot
  wait that long in every CLI, and a lost call would lose the question. The request is a row with
  an id; the call only waits for it, up to 30 minutes, and a wait that ends without an answer
  returns `pending` and leaves the request open. Ending the wait does not end the request — unlike
  `secret_request`, whose timeout closes it, because a decision given late is still the decision.
- **Codex ends an MCP call after 60 seconds** unless the server sets `tool_timeout_sec`. The
  generated config gives `agenthub_sessions` 1860 seconds (the 30-minute wait plus a margin). The
  same limit cut `secret_request`'s ten-minute wait short in Codex; it is fixed by the same line.
- The three tools are built-in self-service tools (docs/builtin-session-tools-policy.md): a
  session's allow list does not have to name them. Asking a person is what an approval would do;
  requiring an approval first would put the same person in front of two prompts for one decision.
- The capability block (#585) and the server's MCP `instructions` both name the tool, because CLIs
  that defer tool schemas otherwise show the model little more than the server's name.

## Who may answer

The owner and the session's **collaborators**; a **viewer** sees the request and cannot answer.
Collaborators can already type into the terminal, where they could answer the same question in the
conversation, so letting them answer here adds no power. Access is resolved by
`ISessionAccessService`, the same rule the terminal, files and model switch use, so a share revoked
a second ago cannot answer. Somebody who cannot see the session gets 404, not 403, so request ids
do not reveal which sessions exist.

- *Rejected: owner only*, as tool approvals were. A team sharing a session wants the person on
  duty to unblock it.

## One answer, everywhere

`DecisionRequestService` holds the flow for the agent's callback, the web API and the chat relays:
validation, who may answer, and closing the request. Closing is one conditional `UPDATE … WHERE
status = 'pending' RETURNING …` in Postgres, so of two people, two relays, or an answer and the
deadline, exactly one wins on every replica, and the loser gets 409. Every close — answered,
expired, withdrawn — goes to the registered `IDecisionObserver`s. The chat relays implement it to
defuse their buttons once the request is closed elsewhere; a new relay (Teams, #99) plugs in by
registering one more observer, without touching the flow.

- *Rejected: an in-memory wait handle.* The agent polls through one replica while the answer
  arrives through another, as with secret and permission requests.
- Deadlines are checked on every read instead of by a timer. The waiting agent reads its request
  every three seconds, so it sees the expiry as promptly as a sweeper would make it, and there is
  no background job to coordinate across replicas.

## In the chat relays

Telegram and Slack post a request with its options as buttons (`TelegramDecisionRelay`,
`SlackDecisionRelay`). Each goes to the same place as a tool approval: the session's conversation
when it still is the owner's linked chat, otherwise the owner's direct messages. A typed answer is
a reply to the Telegram message; in Slack it is the "Answer in your own words…" button, which opens a
modal, or a reply in the prompt's own thread when it has one.
Every copy is recorded on the request (`relay_prompts`). When the request closes anywhere — an
answer in the web app, a button in the other relay, the deadline, the agent withdrawing it — each
copy is edited to say how, and its buttons go.

- **Who answers.** A press or reply runs through `DecisionRequestService.AnswerAsync` as the
  AgentHub account behind it, under the same rule as the web app. On Slack that is the account
  the clicker's workspace-verified email maps to, and `SlackSenderGate` refuses anyone who is not
  the owner or a Collaborator before that, as for approvals. On Telegram it is the account the
  chat is linked to: in a group chat that means everyone in the group answers as that account,
  the same as for the approval buttons there.
- **Button payloads carry an index, never text** (`DecisionAction`: `dec:<index>:<id>`,
  `dec:text:<id>`). The answer recorded is the request's own option, so a crafted payload
  cannot put words in the owner's mouth. The parse is shared so every relay refuses the same
  payloads.
- **What is posted.** The question, the options and up to 1200 characters of context. All of it
  is the agent's own text meant for the person, prepared once for every reader (below). Tool approvals are a different thing and keep the fixed descriptor (no tool input).
- **No double post.** New requests reach the generic notifiers as event `decision`, not
  `question`. The Telegram and Slack notifiers ignore it. They would otherwise post the text a
  second time and point the chat's plain replies at the agent's terminal, where the agent is
  not reading while it waits in its tool call. Signal has no buttons. It posts the request like
  a question with the link to answer in the web app. The n8n webhook receives `decision`.
- **Typed answers are bound to one request** (#613, kept in #795). In Telegram that is a reply to the
  prompt. In Slack it is the button's modal, or a reply in the prompt's own thread when the prompt was
  posted as a message of its own because the session has no thread. The prompt says which applies. A
  reply in a prompt's thread concerns that prompt only, whatever else is open: a strict one answers
  that it takes only its options, a closed one that it was already answered. Neither text reaches the
  agent.
- *Rejected: plain replies in the session thread as answers.* Those already go to the agent's
  terminal; making them mean "answer" while a request is open would make the same message mean
  two things depending on timing. "Show me the logs" would be recorded as the owner's decision. #795
  tried it, with a rule for several open requests, and dropped it for that reason.

### Adding a relay (Teams, #99)

Implement `IDecisionObserver` (`OpenedAsync`: post and `AddPromptAsync` the copy; `ResolvedAsync`:
edit every copy of your platform). Register it as one more `IDecisionObserver`. Parse button
payloads with `DecisionAction`, then answer through `DecisionRequestService.AnswerAsync(principal, id,
answer, "<platform>")`. Nothing in the request flow changes.

## One text for every reader

`DecisionRequestService.CreateAsync` prepares the question, the context, every option and the session
title once, like the agent's chat messages (`MaskSessionTextsAsync`), before the request is stored and
before the texts are cut to length. The inbox, the chats, the history and people the session is shared with
read the same text.

- The answer to the agent carries the option's index in the list without empty and repeated entries. The
  list is built from what the agent wrote, so two options that look the same afterwards keep their places.
- If the texts cannot be prepared, nothing is stored or posted. The agent gets HTTP 503 with
  `temporarily_unavailable_try_again`.
- A typed answer is stored twice in one write: as typed for the agent, which may fetch it again after a lost
  reply, and as the text for people, so the history does not change later. If that text cannot be prepared, the
  answer still counts and a placeholder stands in for it.
- `prepared` marks a complete row. A row without it, for instance from an older version during an update, is
  completed by its first reader; until then it shows placeholders. The polled inbox makes no cluster call for
  complete rows, and asks an unreachable cluster at most every 30 seconds.
- The session title is stored with the request. Without one, people see the short session id.
- *Rejected: one step per relay.* A new relay could forget it, and the web app and the history would
  show another text than the chats.

The question and options are cleaned to one bounded line each before any relay sees them, so an
agent's text cannot pose as the hub on a line of its own. The session is flagged as waiting for
its owner (`questionPending`) until nothing it asked — no decision, no secret — is open.

## Audit

The answered row is the record: question, options, the answer, `answered_by` (the principal),
`answered_via` and `resolved_at`. `GET /api/sessions/{id}/decisions` lists a session's requests of
every state to anybody who can see the session. Rows are deleted with their session and with the
owner's account, and move with an owner handover.

## Limits

Five open requests per session (an agent in a loop must not flood the owner's phone); a question
of 500 characters, up to 10 options of 100, context and typed answers of 4000; a deadline of at most
a week. Asking the same question with the same options again returns the open request instead of
posting it twice — a retried tool call or a resumed turn does exactly that.
