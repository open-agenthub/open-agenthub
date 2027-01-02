# Permissions of a project in Cursor

Which permissions does the real Cursor CLI end up with when a project brings its own? [The decision](../../docs/cursor-permissions.md).

```sh
PROOF_CURSOR=<folder with cursor-agent and index.js> PROOF_RUNTIME=<repo>/agent-runtime PROOF_NODE_MODULES=<session-agent>/node_modules node proof.mjs [case ...]
```

The real entrypoint starts the real CLI. No account is needed: a stand-in on this machine answers the sign-in, and a copy of the CLI writes down the
permissions it has put together before it uses them. Port 18991 has to be free. In the image the CLI is in `/usr/local/share/cursor-agent/versions/<version>`.
Repeat it before a new version of Cursor goes in; if the CLI puts its permissions together in another way, the proof says so.

Three cases ask the CLI's own comparison which MCP tools it refuses, because a session can give a server another name.

Result with 2026.12.29-c9d2c23: 22 of 22. The last two cases take our part out and expect that the project's entries count.

**Not shown:** that a command is really refused. That needs a model turn, which needs an account.
