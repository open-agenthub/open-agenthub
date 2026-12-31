# Claude Code's own messages in a conversation (#1000)

Claude Code records background tasks that ended, summaries of a compaction, local commands, shell
lines and scheduled prompts as lines of type `user`. The Workspace showed them as raw markup under
"User", as if the person had written them. They are notes now: one line, the rest folded.

## Who wrote a line

The record decides, never the text. People paste such blocks to ask about them, and a rule by text
took their words away.

| Recorded beside the text | Shown as |
|---|---|
| `origin.kind` `task-notification` | background task, with how it ended |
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
Should the CLI record one both ways, it appears once. The whole text is compared, not the task's id:
an agent sent on its way again ends a second time under the same id.

## What is sent

The entry keeps the role `note` and a line that is complete by itself, so an older web app, a relay and
a screen reader lose nothing. `notice` adds the kind, the state and the folded text, cut to 2,000
characters, a summary to 20,000. The markup is searched for its known parts, not parsed as XML: it is
not XML, and every part can be missing. The browser shows the folded text as plain text only.

Chat mode reads the CLI's stream in the browser, where the same things are marked differently
(`isSynthetic`, `local_command_run`, `task_notification`). It builds the same notes there.

## Positions

Callers of the remote API and the MCP tools keep a character position. Printing only the line there made
the text shorter, by many thousand characters for a summary, and a poller carried over the update
would have skipped answers. The recorded text therefore stays, only its heading changes from "User" to
"Note", which has the same length. New lines only move later text back, so an old position repeats
something and never skips; a test compares every position with what 1.41 printed. A versioned position
was rejected: every caller would have to learn it for a shorter text. Open conversations in the browser
count entries and are read again once, because the conversation's id changes.

## Other agents

Checked with Codex 0.180.0: its injected messages and shell lines were hidden already. A compaction runs
at the provider and needs an account. OpenCode marks its own parts `synthetic`, and the export skips
them. Cursor has no native record. OpenClaw was read, not run.
