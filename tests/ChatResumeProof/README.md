# Chat restart proof

From the repository root, use separate shells with an empty disposable Postgres
database, .NET 10, the pinned Claude and Codex executables on PATH and the runtime
Codex managed hooks. Install agent-runtime/session-agent dependencies first.

```sh
RESUME_PROOF=1 PROOF_URL=http://127.0.0.1:8658 ConnectionStrings__Postgres='Host=127.0.0.1;Port=54329;Username=postgres;Database=proof658' dotnet run --project tests/DecisionRequestProof/RelayHost
node tests/DecisionRequestProof/model.mjs 18613 /tmp/model658
node tests/ChatResumeProof/proof.mjs /tmp/model658
```

The relay host runs real Telegram polling, Slack Socket Mode, sender checks, Postgres
state and locks, conversion rules, callback authentication and completion delivery.
It substitutes loopback chat APIs, identity, licence and pod provisioning. The script
creates isolated CLI homes, saves a prior turn, then starts the real interactive
runtime on port 18658 after conversion. A model request must contain the saved turn
and both new messages. Each burst must start once and return a completion. A third burst starts a fresh Claude copy and preserves the schedule. The proof also checks group, Viewer and running-session limit refusals. No cluster
or live provider is required. Use a new empty database for each run because the scheduled copy is retained.

`node tests/ChatResumeProof/proof.mjs /tmp/model658 stuck` is a run of its own, also with a new database: Claude's session is
restarted and its agent never comes up, the reply to the schedule arrives in its fresh copy meanwhile, and Claude's session
can be paused, which its chat then hears (#937, #903).
