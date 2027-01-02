# Copies of a shared session in Slack and Telegram, on real hubs

Shows who gets a copy and whose answer counts ([docs/chat-relay.md](../../docs/chat-relay.md),
[docs/session-sharing.md](../../docs/session-sharing.md)) with real hub processes, real PostgreSQL, real token
validation and a real Socket Mode connection. Slack, Telegram and the cluster are stand-ins behind a local TLS proxy
that refuses every other address. All names and tokens are made up.

1. A released hub has shares and an open decision. The new hub starts beside it: nothing is sent about them.
2. Mixed versions: a question at either hub, an answer at the released one, a late press.
3. Two new hubs: ten times three answers at the same moment, from Slack at both and from the web app.
4. One slow conversation: the agent's hook and the other person do not wait. A long answer stays in one thread.
5. What ends a copy: another sender, a removed share, sharing again, an address no longer confirmed, the off button.

```bash
tests/EnterpriseGroupsProof/build-test-backend.sh /tmp/hub   # the branch, with a throwaway licence key
# The released hub: a worktree of its tag, with PublicKeyPem in EnterpriseLicense.cs copied from /tmp/hub/wt, built.
PROOF_DB="Host=127.0.0.1;Port=5432;Username=postgres;Database=<empty database>" \
PSQL="psql -h 127.0.0.1 -U postgres -d <the same database>" \
WS_MODULE=$PWD/agent-runtime/session-agent/node_modules/ws \
  node tests/SharedChatProof/proof.mjs <hub dll> <released hub dll> /tmp/hub/licence-key.pem
```

Not covered: Slack itself, and a reply to a question of the terminal, which needs a pod (`SharedSlackTests`).
