# A session with and without the repository's own agent settings

```sh
S=/path/to/scratch; mkdir -p $S/cli $S/bin; (cd $S/cli && npm init -y && npm i @anthropic-ai/claude-code@VERSION @openai/codex@VERSION opencode-ai@VERSION)
curl -fsSL -o $S/bin/proot https://proot.gitlab.io/proot/bin/proot && chmod +x $S/bin/proot
node tests/ProjectSettingsProof/proof.mjs $S            # every case, about a minute
node tests/ProjectSettingsProof/proof.mjs $S resume     # one of them
```

Use the versions of the Dockerfiles. Needs `node_modules` of a session agent with a built `node-pty` (`RUNTIME_NODE_MODULES`,
by default the one of the session this runs in), no docker and no account.

Each case starts the real entrypoint and session agent with the real CLI on a throwaway repository that brings MCP servers, hooks
and a plugin. Each of them writes its name when it starts. The model is a local stand-in that records what it was sent.

- `<agent>-used` is the control: without the setting they start.
- `<agent>-left-out`, `-subfolder`, `-links`, `-two-repositories`: nothing starts, the instructions arrive, and the agent is told.
- `provider-switch`: Codex, then Claude Code, then OpenCode in the same folder, and the settings allowed at the end.
- `resume`: saved state and a new clone, then a change made in the session, which stays and is used.
- `cannot-leave-out`, `damaged-repository`: the session does not start and says what to do.

Not covered: Cursor, which needs an account, and OpenClaw, which loads none of the files.
