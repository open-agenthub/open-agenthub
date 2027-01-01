# What a session relies on in OpenCode

Run it before `OPENCODE_VERSION` is raised ([the list](../../docs/agent-runtime-updates.md)). It starts the real start script with the real OpenCode
and the real managed configuration in `/etc/opencode`, 24 times in small projects:

- the hub or a person decides about a command, and the rules and agents of a project do not change that,
- without the policy plugin there is no model at all, and another version than the image's does not start,
- the model's address and key stay with the session,
- a finished turn, a question, usage and a limit reach the hub, each once.

```sh
S=/path/to/scratch; mkdir -p $S/bin $S/cli/bin $S/cli/lib; cd $S
curl -fsSL -o bin/proot https://proot.gitlab.io/proot/bin/proot && chmod +x bin/proot
npm i --prefix new opencode-ai@VERSION
cp -r new/node_modules/opencode-ai cli/lib/ && ln -s ../lib/opencode-ai/bin/opencode.exe cli/bin/opencode
mkdir cli/lib/opencode-ai/etc && cp <repo>/agent-runtime/opencode/installer.npmrc cli/lib/opencode-ai/etc/npmrc
node <repo>/tests/OpenCodeGateProof/proof.mjs $S            # or with a part of a case name
```

Without the `npmrc` OpenCode can take many GB (#1034). Needs Linux, the `node_modules` of a session agent with a built node-pty
(`PROOF_NODE_MODULES`, by default the one of the session this runs in) and the ports 17682, 18992 and 18993. Model and hub are local, and no account is
needed. A failed case keeps its folder with the log.

Result with 1.18.35 and with 1.19.6: 24 of 24, about two minutes.

A case must not pass because nothing happened. Reaching the time limit fails, a refusal has to be in the result that the model gets, and a
session without a model has to end with OpenCode's own "Model not found". When you change a case, break it once on purpose. These were broken and
failed: a turn without the subagent, an OpenCode that crashes or hangs at the start, the plugin and the provider list left whole, a model that stops
answering, a project without the rule, and a runtime without `withoutRepositoryProviders` (the four provider cases and the one with our key).

Not covered: a sign-in, a model of a real provider, and a resumed session.
