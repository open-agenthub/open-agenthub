# First message proof

Checks in a built runtime image that the first message of a session reaches the agent as task text, whatever it
looks like: a word that is also a command (`mcp`, `resume`), an option (`--version`, `--pure`), a configuration
value, or a single `-`. Run it with every new CLI version and before a release.

```bash
cd tests/FirstMessageProof
docker run --rm --network none --read-only --user 1000:1000 --tmpfs /tmp:rw,exec,mode=1777 \
  --tmpfs /workspace:rw,uid=1000 --tmpfs /home/agent:rw,exec,uid=1000 \
  -v "$PWD/gate.mjs:/gate.mjs:ro" --entrypoint node IMAGE /gate.mjs claude      # or codex, opencode
```

Codex and OpenCode also need the managed configuration that the init containers write in a cluster
(`AgentPodSpecFactory.cs`): mount `/etc/codex/requirements.toml` or `/etc/opencode/opencode.json`, made with
`codex/project-requirements.js` or `opencode/managed-config.js` from the same image.

It starts the real entrypoint and CLI for each text, interactive and autonomous, against a model and a hub inside the
container. No account and no network are needed. A case passes when

- the text arrived at the model,
- the hub was asked about the command the model wanted to run,
- that command, which the hub refuses, did not run,
- the message itself started no program.

The last line is `ALL PASSED`, or the number of failed cases with exit code 1. `-e VERBOSE=1` prints the log of a
failed case.

**Control:** the images of 1.46.0 must fail, and `fix it` must pass there. If `fix it` fails, the setup is wrong, not
the image. Measured in the published images: 28 of 40 cases fail in 1.46.0, none in 1.46.1.

**Not covered:** Cursor and OpenClaw, because a local model endpoint exists for the other three only. For them
there are the unit tests of `agent-runtime/common/prompt-argument.js` and the drivers; a Cursor version also needs one real session.
