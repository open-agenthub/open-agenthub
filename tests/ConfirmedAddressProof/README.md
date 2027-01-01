# Confirmed addresses on a real hub

Shows what a real hub stores and answers for each form of the `email_verified` claim
([docs/confirmed-addresses.md](../../docs/confirmed-addresses.md)): real token validation against a local issuer, real
PostgreSQL, real endpoints for the share dialog, Settings and the admin area. No cluster, no outside address, and
every name is made up. Sharing needs a licence, so the hub is built with a throwaway licence key:

```bash
tests/EnterpriseGroupsProof/build-test-backend.sh /tmp/hub     # prints the dll
PROOF_DB="Host=127.0.0.1;Port=5432;Username=postgres;Database=<empty database>" \
  node tests/ConfirmedAddressProof/proof.mjs <dll> /tmp/hub/licence-key.pem [dll of an older hub]
git worktree remove --force /tmp/hub/wt
```

With an older hub it also shows that one still works on the changed table, as during a rolling update.

Not covered: Slack itself. `ConfirmedAddressTests` checks the direct message with a stand-in.
