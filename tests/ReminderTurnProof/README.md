# Reminder turn proof (#1090)

What the real CLIs report to the hub when the skill reminder continues a turn. Each script starts
the CLI in a PTY with this checkout's hooks, a stand-in model and a stand-in hub, and prints every
raw hook payload, every call to the hub and, at the end, what was sent as a message. No login, no
container and no root needed. The model's answers are fixed, so a run shows which answer was sent.

```bash
node claude.mjs plain        # Claude Code from PATH, or CLAUDE_BIN; waits a minute for the idle notice
CODEX_BIN=<codex> node codex.mjs plain
```

The scenarios are listed at the top of each script. `PROOF_TMP` chooses where the temporary homes go, each
with the recorded `screen.txt`, `RUNTIME_SOURCE` runs another checkout's `agent-runtime`.

## To the chats

`hub.mjs` runs the same scenarios and passes the hooks' calls to the real backend: the relay host of
`tests/DecisionRequestProof`, with real controllers, stores, relays and completion worker on a real
Postgres, and stand-ins for the services of Telegram and Slack. It compares what the owner's Telegram
chat, the Slack thread and a Collaborator's private chat each got with the one list of messages they must
get. `unattended` starts the CLI through the real session agent (`run.cjs`).

```bash
COMPLETION_PROOF=1 SHARED_PROOF=1 ConnectionStrings__Postgres=<empty database> \
  dotnet run --project tests/DecisionRequestProof/RelayHost &
FORWARD=http://127.0.0.1:8613 IDLE_MS=3000 CODEX_BIN=<codex> NODE_PATH=<node_modules with node-pty> node hub.mjs
```

`FROM_CHAT=1` sends the prompt from the owner's Telegram chat first (#1105). Use `IDLE_MS=8000` with it, so that
Claude's idle notice comes after the "done" notice as it does in a pod, and run Codex with and without
`REMINDER_MS=5000`, because the "done" notice waits three seconds.

`busytool` and `busyanswer` type a message into an ordinary turn that is still running (#1121). With
`FORWARD` the message comes from Telegram as well, and `PERSON_MS` is how long its answer takes.
`VIA=slack` uses the Slack thread, and `PASTE=1 PERSON_TEXT=image|photo|pdf|images` a message with files, pasted
as the session agent does it. `CHAT=first` sends the running prompt from Telegram instead and types the waiting one, `CHAT=both` sends both.
`busytwo`, `busyagent` and `busytask` put a second message, one of another agent or the end of a background
command in its place, and `PERSON_TEXT=lines|long` changes the message. The `queue` lines show what Claude's
transcript says about waiting prompts at each Stop.

`RUNTIME_SOURCE=<checkout>/agent-runtime` runs the hooks of another version against this backend. For a
new runtime with an older backend, build the relay host in a checkout of that version.

`opencode.mjs` measures the same for OpenCode, through the CLI's own server instead of its TUI. Read its header
before the first run: the CLI can take many GB of memory.

Differences from a session pod: Codex reads the hooks from its user configuration instead of
`/etc/codex`, and the approval hooks are left out. `IDLE_MS` shortens Claude's
minute through the CLI's own setting. Cursor is not covered, its CLI needs a login.
