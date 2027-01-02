# Mixed MCP entries at startup

Run from the repository root in an isolated Linux session with the image's
`/opt/session-agent/node_modules`, Node, Codex in `/usr/local/bin` or named by CODEX_CLI, the Cursor installer
in a disposable home and a scratch directory outside the checkout. Install
proot at `$S/bin/proot` and the image's OpenClaw version with
`npm install --ignore-scripts -g --prefix "$S/oc" openclaw@2026.7.1-2`.
Reserve loopback ports 17681, 18092, 18192 and 18600. Use a fresh scratch
directory because the OpenClaw rig replaces its own rig subdirectory.

```sh
export NODE_OPTIONS=--max-old-space-size=1024
export CURSOR_CLI="$S/home/.local/bin/cursor-agent"
bash tests/McpEntriesProof/interactive.sh "$S" codex
bash tests/McpEntriesProof/interactive.sh "$S" cursor
bash tests/McpEntriesProof/openclaw.sh "$S"
```

Each entrypoint gets a working local server, a second one called "good.name", which arrives as
`good_name`, and an unsupported header. Beside the servers stand `inputs` and `permissions`, and a
server that refers to an input (#1111).
Check the callback, agent instructions and logs for the server name and
fixed reason. The marker must stay out of logs. Codex discovers the tool in
the running session. Cursor reaches interactive login, then its CLI lists
tools using the same home without signing in. The OpenClaw rig uses its
normal probe and completes a turn against a local model. These checks cover
startup and discovery, not a hosted model's choice to call a tool.
