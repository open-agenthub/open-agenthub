# The session's own hooks in Claude Code

The approvals of a session and its MCP sharing policy are hooks of Claude Code. This proof starts the real entrypoint and the real
CLI in projects with different settings of their own, and checks that the hub decides about a command in every one of them.
[The decision](../../docs/claude-hooks.md) says how that is done.

A stand-in hub answers "no" (in one case "yes"). A stand-in model asks for one harmless command, `touch`. Nothing leaves the machine.

```sh
PROOF_RUNTIME=<repo>/agent-runtime PROOF_NODE_MODULES=<session-agent>/node_modules node proof.mjs [case ...]
```

It needs `claude` and `git` on the `PATH` and a temporary directory in which programs may run. It works on a copy of the runtime that keeps
its files in that directory. The ports 18990 to 18992 have to be free. CI runs it in the built image, so a new version of the CLI that
ranks settings in another way fails there. The last case takes our line out and expects the opposite result; if it fails, the other
cases have stopped testing something.

Result with Claude Code 2.1.358: 15 of 15, about a minute.

Not covered: MCP servers, a session in the chat view, and programs that a project starts by itself (see the limits in the decision).
