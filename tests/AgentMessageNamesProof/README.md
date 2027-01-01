# Messages between agents have the names of secrets

Two sessions of one project, each with a secret of its own, through the real hub, a real API server and PostgreSQL.
The sender uses the real `agent-runtime/sessions/server.mjs`. No agent CLI and no pod run; the message waits in the inbox.

Checked: the stored text, the answer of `agent_send`, the text the receiving agent takes, the notice to a webhook, a
message of a person, the title and prompt of a session started with `session_create`, the time of a send, and, with
`OUTAGE=1`, that a message and a new session are refused and nothing is kept while the hub may not read secrets.

```sh
# The hub runs on 127.0.0.1:8080 in insecure dev mode with N8n__WebhookUrl=http://127.0.0.1:8699/
# (tests/SecretRequestProof/backend.mjs starts it). RUNTIME has agent-runtime's sessions and common folders and node_modules.
PGHOST=127.0.0.1 PGUSER=postgres PGDATABASE=proof RUNTIME=/tmp/runtime OUTAGE=1 node proof.mjs
```

For `OUTAGE=1` the hub runs as the service account `default:hub`, with one cluster role for secrets and one for the rest. The
proof deletes and creates the binding `hub-secrets` with `kubectl`.

`COUNT` sets the number of timed messages (200). The proof deletes its sessions, project and secrets at the end.
