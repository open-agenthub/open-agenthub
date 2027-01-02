# Claude Code's own messages in a conversation (#1000)

Claude Code records background tasks that ended, summaries of a compaction, local commands, shell
lines and scheduled prompts as lines of type `user`. The Workspace showed them as raw markup under
"User", as if the person had written them. They are notes now: one line, the rest folded.

## Who wrote a line

The record decides, never the text. People paste such blocks to ask about them, and a rule by text
took their words away.

| Recorded beside the text | Shown as |
|---|---|
| `origin.kind` `task-notification`, or a queued command of that mode without an origin | background task, with how it ended |
| `isCompactSummary` | boundary "Earlier conversation was summarised" |
| `isMeta` with `turnOrigin` `scheduled` | "Scheduled prompt" |
| no origin and no `promptSource`, and the whole text is command markup | command, output |
| `origin.kind` `human`, or `promptSource` `typed` or `sdk` | the person |
| `origin.kind` `plugin` | as before: messages of other agents come this way |
| any other `origin.kind`, not typed or sent | "System message" |
| nothing of this | the person, as older versions recorded it |

`sdk` matters: chat mode and unattended runs record a person's prompt without an origin. A person's own
command such as `/deploy now` carries origin `human` but no `promptSource`; it is shown as typed.
Other meta lines, a hook's answer among them, are guidance for the model and stay hidden.

A task that ends while the agent works is recorded as an attachment, which was not shown at all.
Should the CLI record one both ways, it appears once, paired one to one. The whole text is compared, not
the task's id: an agent sent on its way again ends a second time under the same id.

Recordings of old versions have neither origin nor source. A person who then sent nothing but, say,
`<bash-input>hi</bash-input>` cannot be told from the CLI, and the message shows as a shell line.

## What is sent

The entry keeps the role `note` and a line that is complete by itself, so an older web app, a relay and
a screen reader lose nothing. `notice` adds the kind, the state and the folded text, cut to 2,000
characters, a summary to 20,000. The markup is searched for its known parts, not parsed as XML: it is
not XML, and every part can be missing. The browser shows the folded text as plain text only.

Chat mode reads the CLI's stream in the browser, where the same things are marked differently
(`isSynthetic`, `local_command_run`, `task_notification`). It builds the same notes there.

## Two versions at the same time

During an update, replicas of both versions read and write the same sessions. Callers of the remote API
and the MCP tools keep a character position, a handover is checked against the first turn, and a
sealed history is cut at a number of characters. All of that has to come out the same in both, or
somebody misses an answer.

The reader of 1.41 therefore stays as it was and its entries say what they said. How the Workspace shows
an entry is kept beside it, and entries for records 1.41 passed over are marked as the Workspace's own;
the plain text, the first turn and the bounds pass over them. Only a heading differs: "Note" instead
of "User", which has the same length. In the database the rows are those of 1.41, and the Workspace's
part is a column of its own that 1.41 does not read.

Four other forms were built or tried and dropped:

- Printing only the short line: the text became shorter, and a position from before skipped answers.
- Printing the new records as well: the text became longer, and a position from the new version skipped
  text of the old one.
- Changing the entries and restoring the old text when printing: every other use of them needed its own
  repair, and the check of a handover passed over a message.
- Extra fields in the stored rows: 1.41 ignored the fields and printed the extra rows.

A versioned position was rejected: every caller would have to learn it.

A test holds text, first turn and rows against what release 1.41.0 itself made of recordings and of random
mixtures of records (`tests/ClaudeOwnMessagesProof/random-transcripts.py`).

Open conversations in the browser count entries and are read again when the conversation's id changes,
which it does once with the update.

## Other agents

Codex 0.180.0 (#1240) names the kind of each message (`content_item_kinds`), and that decides. A shell line of the
person's own is a note with its exit code and the output folded, Escape is "Turn stopped". Both were hidden,
so the agent seemed to fall silent or to know things nobody had told it. They are the Workspace's own entries, for the
reasons above. Startup context and the text of a selected skill stay hidden, they are for the model. So does a message about a
subagent, which was never seen recorded, and everything of old versions, which name no kinds: only the text
could tell there. A shell line run during a turn that is then stopped is never recorded as a message and does not
show. A compaction runs at the provider and needs an account. OpenCode marks its own parts `synthetic`, and the export skips
them. Cursor has no native record. OpenClaw was read, not run.
