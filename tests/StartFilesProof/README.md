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

The first process exits immediately after the hub accepts its confirmation.
The fixture calls the same store operation as a resume without a conversation.
A second process uses the retained volume and a fresh launch ID. It must put
both file paths and the original task into its first prompt.

For the missing-file case use a fresh database and run
`node tests/StartFilesProof/first-turn.cjs --missing`. After a successful
confirmation, the fixture drops the response and deletes the first file
through the Files API. The replacement must wait until the owner explicitly
chooses to start without it. The prompt then names it as missing.

For the ordinary path run `node tests/StartFilesProof/ordinary.cjs` from the
root of a full checkout with the same dependencies. Optionally pass the
baseline revision. It compares creation of the common runtime up to the
recorded PTY spawn in alternating order after warm-up. It checks every
launch is synchronous and makes no file callback. These timings exclude
cluster scheduling, provider startup and model response time.
