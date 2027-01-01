# Messages between agents have the names of secrets

Two sessions of one project, each with a secret of its own, through the real hub, a real API server and PostgreSQL.
The sender uses the real `agent-runtime/sessions/server.mjs`. No agent CLI and no pod run; the message waits in the inbox.

Checked: the stored text, the answer of `agent_send`, the text the receiving agent takes, the notice to a webhook, a
message of a person, the title and prompt of a session started with `session_create`, the time of a send, and, when the
two commands are given, that a message and a new session are refused and nothing is kept while the hub may not read secrets.

```sh
# The hub runs on 127.0.0.1:8080 in insecure dev mode with N8n__WebhookUrl=http://127.0.0.1:8699/
# (tests/SecretRequestProof/backend.mjs starts it). RUNTIME has agent-runtime's sessions and common folders and node_modules.
PSQL='psql -h 127.0.0.1 -U postgres -d proof -qAt' RUNTIME=/tmp/runtime \
SECRETS_OFF='kubectl delete clusterrolebinding hub-secrets' \
SECRETS_ON='kubectl create clusterrolebinding hub-secrets --clusterrole=hub-secrets --serviceaccount=default:hub' \
node proof.mjs
```

`COUNT` sets the number of timed messages (200). The proof deletes its sessions, project and secrets at the end.
