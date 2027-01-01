# The session's own hooks in Claude Code

Claude Code asks AgentHub before it uses a tool, and that is a hook: `claude/hooks/pretooluse-hook.sh` for approvals,
`claude/hooks/mcp-policy-hook.sh` for the MCP sharing policy. They belong to the session and work the same in every project, whatever
settings the project has.

| What | How |
|---|---|
| Hooks stay on | `disableAllHooks: false` in the file the driver passes with `--settings` (`claude/provider-address.js`). It ranks above the settings of a project, also for a file that appears while the agent runs |
| Hooks use the pod's values | Each one starts with an empty environment (`claude/own-hooks.js`), like the built-in MCP servers ([builtin-server-config.md](builtin-server-config.md)). `own-hook.mjs` gives it the values from `/tmp/agenthub-hook-env.json` (mode 0600, written by the entrypoint) and replaces itself with the command |
| No shell in between | `command` and `args` in the settings: the CLI starts `/usr/bin/env -i` directly |
| Nothing starts before that | `LD_PRELOAD`, `LD_AUDIT`, `LD_LIBRARY_PATH` and `CLAUDE_CODE_SHELL_PREFIX` keep the pod's value through the same `--settings` file |

If the values cannot be read, a tool call is refused. Claude Code takes only exit code 2 for a refusal; after any other failure of a hook
it goes on, and a rule of the project could allow the call.

`own-hook.mjs` needs `process.execve`, which Node has since 22.15 and 23.11. An older one cannot occur: the images have Node 26, and a
custom image gets that same program copied in beside the runtime, first on its `PATH`.
The extra start costs about 25 ms for each tool call (103 to 127 ms for a command, 178 to 205 ms for an MCP tool, with a hub that answers at once).

A hook that reads a new variable finds every `AGENTHUB_` variable of the pod there, except keys of a model. Others have to be added
in `own-hooks.js`.

A project's own hooks still run beside ours. They can refuse a call, but a "yes" of theirs does not replace ours.

## Limits

- It is not isolation. Programs of a project run as the same user as the agent and can change the same files. To leave a project's settings out
  altogether there is [project-agent-settings.md](project-agent-settings.md).
- A hook of the project can change the input of a call after the answer. Only the hooks of an administrator could prevent that.
- A project can no longer set the four variables above for the agent's commands through its settings. A script can still set them.

## Rejected

- **Listing variables to clear**: curl alone reads its settings from several places, and a list is never complete.
- **Managed settings in `/etc/claude-code`** with `allowManagedHooksOnly`: they would switch off every hook of a project too, also useful ones.
- **Checking the project's files at the start**: a file can appear later.

`tests/ClaudeSessionHooksProof` repeats the measurement with the real CLI, and CI runs it in the image. Checked with Claude Code 2.1.358.
