# The lists of slash commands (#782)

`record.mjs <claude|codex|cursor>` writes `agent-runtime/<agent>/slash-commands.json` from the `/` menu of the version the
Dockerfile pins. Run it after a version changed; the test `the commands were read from the version the image has` asks for it.

```bash
(cd agent-runtime/session-agent && npm ci)
node tests/SlashCommandProof/record.mjs codex
```

It fetches the pinned CLI into a temporary folder (or takes `CLI_BIN`) and needs no account: a new home folder, a made-up
key and a local stand-in for the service. It reads the whole menu, sends each **new** command the way the Workspace does
and looks at what the terminal shows:

| What happens | In the list |
|---|---|
| It answers, or opens a menu the Workspace can show | offered |
| It opens a screen of its own | `terminal`: offered as "in the terminal" |
| The next message is in another conversation | `effect: "new-conversation"`: the composer warns |
| The CLI ends | left out, except for `/exit`, `/quit` and `/logout` |

Texts and marks of commands that are already in the list stay, so a correction by hand survives. `--again` tries every
command (about 15 minutes each for Claude Code and Codex). The file works as it is written; what the script cannot see can be
added by hand:

- whether a command changes the conversation, if it opens a screen or asks something first, or for Cursor, which answers
  no message without an account. Without the mark only the warning in the composer is missing;
- a command that needs an account or that the provider switches on from outside. Claude Code and Codex reach nothing but
  the stand-in, so the list is the same for everybody who runs the script.

If `node-pty` cannot be built, point `PROOF_NODE_MODULES` to a `node_modules` that has it and `@xterm/headless`.
