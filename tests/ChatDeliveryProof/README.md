# Long answers to the chats (#1116)

The real backend (the relay host of `tests/DecisionRequestProof`) with stand-ins for the services of
Telegram and Slack that take their time, and a reporter that gives up after three seconds as the hook of
Codex does. Checks that every part of an answer arrives once and in order, that two answers do not mix,
that a clean shutdown finishes a running delivery, that one it cannot finish ends with the hint, and that a
prompt written from chat while an older answer waits still gets its own answer.

```bash
dotnet build tests/DecisionRequestProof/RelayHost -o <dir>
# Five hubs at once, with the empty databases delivery1 to delivery5.
PROOF_POSTGRES='Host=127.0.0.1;Port=54329;Username=postgres;Database=delivery' \
  node tests/ChatDeliveryProof/proof.mjs <dir>/RelayHost.dll
```

Against the backend of an older version the first scenario fails: the last part is missing.
