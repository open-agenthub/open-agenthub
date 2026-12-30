# Proof: the MCP servers of a project

Shows that a server selected in a project (`docs/project-mcp-servers.md`) really reaches the agent. Needs a hub of
your own that signs in the users `alice` and `bob`, and the cluster it writes to. Everything made is deleted again;
the stored API key of `alice` is replaced by a placeholder, so never point this at a hub somebody uses.

```bash
export API=<script: node api.mjs <user> <METHOD> <path> [json], prints "<status> <body>">

# Hub, the secret in the API server, and the pinned Claude Code with a stand-in for the model
KUBECTL=kubectl NAMESPACE=agenthub-sessions CLAUDE=<claude, the version of agent-runtime/claude/Dockerfile> node proof.mjs

# Two hub processes on the same database and cluster: moving a routine into a project while it is being deleted
HUBS=http://<first>,http://<second> TOKEN=<an access token of alice> KUBECTL=kubectl NAMESPACE=agenthub-sessions node replicas.mjs

# Project settings (also changed in two windows at once), New task and the ⚠ indicator, at 1280 px light and 390 px dark
UI=https://<host> OUT=<dir> PLAYWRIGHT_FROM=<file next to node_modules> node browser.mjs
```

`proof.mjs` gives the CLI only the project's server out of the secret: the hub's own entry points at an address
inside the cluster. It does not run a pod, so that a kubelet mounts the secret is not shown here.
