# First turn with local session files

Use an empty disposable PostgreSQL database on loopback. Install the runtime
dependencies in `agent-runtime/session-agent` with `npm ci --ignore-scripts`.
From the repository root, build and run the local Files proof host with the
following environment. Set `ConnectionStrings__Postgres` to that database.

```sh
dotnet build tests/FileTypesProof
MODE=pod START_FILES=1 PROOF_PORT=18581 AgentHub__AgentPort=18582 \
  dotnet tests/FileTypesProof/bin/Debug/net10.0/Proof.dll
```

Run `node tests/StartFilesProof/first-turn.cjs` in another shell. Stop the
host and discard the database afterwards. Use a fresh database for each run.

The host seeds a waiting session. The hub, session agent HTTP service, file
storage, registration, materialization and release callback are real. The
session lookup, authentication and pod identity use local fixtures. A recording
terminal checks both file contents at launch. No model or cluster is needed.
