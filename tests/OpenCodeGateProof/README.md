# What a session relies on in OpenCode

Run it before `OPENCODE_VERSION` is raised ([the list](../../docs/agent-runtime-updates.md)). It starts the real start script with the real OpenCode
and the real managed configuration in `/etc/opencode`, 47 times in small projects:

- the hub or a person decides about a command, and the rules and agents of a project do not change that,
- without the policy plugin there is no model at all, and another version than the image's does not start,
- the model's address and key stay with the session,
- a finished turn, a question, usage and a limit reach the hub, each once,
- the task of an unattended run reaches the model and the saved transcript exactly as written, also on a resume and after an account switch, and is
  not in the log,
- Ctrl+C and the end of the pod stop a run, and a command that reads standard input gets its end instead of hanging.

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

Result with 1.19.6: 47 of 47, about four minutes. The first 24 also passed with 1.18.35.

`PROOF_RUNTIME=<folder agent-runtime of another commit>` runs the same cases with that runtime, and `PROOF_TIMES=1` prints how long a stop took and how
the session ended. With the runtime before #1080, 8 of the 23 cases from "task: a word" on pass: the texts OpenCode leaves alone, and stopping.

A case must not pass because nothing happened. Reaching the time limit fails, a refusal has to be in the result that the model gets, and a
session without a model has to end with OpenCode's own "Model not found". When you change a case, break it once on purpose. These were broken and
failed: a turn without the subagent, an OpenCode that crashes or hangs at the start, the plugin and the provider list left whole, a model that stops
answering, a project without the rule, and a runtime without `withoutRepositoryProviders` (the four provider cases and the one with our key).

Not covered: a sign-in, a model of a real provider, and an interactive resume. A command of the agent can outlive OpenCode for a moment after a stop,
before and after #1080; in a cluster it ends with the pod, and the proof does not count it.
