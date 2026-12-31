# Claude Code's own messages (#1000)

`record.mjs` runs the pinned Claude Code in a real terminal against a local stand-in for the model
and has it write every message of its own we could provoke: background commands that finish, fail and
end during a turn, a monitor, local commands, a shell line, a custom command, a scheduled prompt and a
compaction. A person pasting such a block is in it as well, and the same through `-p` and chat mode's
`stream-json`, where prompts carry no origin. No account and no real home are used; it takes about
five minutes.

```sh
npm i @xterm/headless@5.5.0            # in a scratch directory
XTERM=<that directory> node tests/ClaudeOwnMessagesProof/record.mjs <outdir>
python3 tests/ClaudeOwnMessagesProof/fixture.py <outdir>/transcript.jsonl \
  > tests/AgentHub.Api.Tests/Fixtures/claude-own-messages.jsonl
```

Repeat it after a version bump and read the difference: a new field or origin shows up here first.
A command stopped in `/tasks` is recorded with the status "killed", without an origin and only as an
attachment. One the agent stops with TaskStop leaves no message.

For the pictures, print the recording as the hub serves it, run Vite on port 5865 from `frontend` and

```sh
dotnet <bin>/page.dll tests/AgentHub.Api.Tests/Fixtures/claude-own-messages.jsonl > page.json
node tests/ClaudeOwnMessagesProof/browser.cjs page.json
```

`page.dll` is `../ModelSwitchNoteProof/page`. PLAYWRIGHT is the path of playwright-core, CHROMIUM the browser and
SHOTS a path prefix outside the repository. BASELINE=1 takes only the pictures before.
