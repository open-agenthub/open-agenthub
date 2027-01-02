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

`proof.mjs` expects release 1.48.0 as the released hub: later ones already send Slack copies.

`choices.mjs` does the same for people who come in through a group, a project or a parent session. `rig.mjs` is the part
that both use. Its released hub is the last commit before this feature.

1. The new hub starts beside the one before. Nobody gets anything new, and no question is sent twice.
2. The switches, and why each person gets a message. What a project sends: questions and failures, no results.
3. Two new hubs: ten times three answers at the same moment.
4. Access ends and comes back; the identity provider does not answer for too long.
5. Twenty sessions fail at once while the chats take one message a second. The person's own messages still come first.

```bash
tests/EnterpriseGroupsProof/build-test-backend.sh /tmp/hub   # the branch, with a throwaway licence key
# The released hub: a worktree of its tag, with PublicKeyPem in EnterpriseLicense.cs copied from /tmp/hub/wt, built.
PROOF_DB="Host=127.0.0.1;Port=5432;Username=postgres;Database=<empty database>" \
PSQL="psql -h 127.0.0.1 -U postgres -d <the same database>" \
WS_MODULE=$PWD/agent-runtime/session-agent/node_modules/ws \
  node tests/SharedChatProof/proof.mjs <hub dll> <released hub dll> /tmp/hub/licence-key.pem   # or choices.mjs
```

`page.mjs` uses the switches of the start page by keyboard, in Chromium at 1440 and 390 px, light and dark, against a
real hub, and compares with the database. It takes the same arguments (the released hub is not used) and also
`PLAYWRIGHT=<folder of node_modules>`, `CHROMIUM=<program>`, `FRONTEND=$PWD/frontend` and, for pictures, `OUT=<folder>`.

Not covered: Slack itself, and a reply to a question of the terminal, which needs a pod (`SharedSlackTests`).
