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

## New task page

Run from the root of a full checkout of the page branch. Tested on Linux
with Node 26.15.1, Chromium 158, Vite 8.4.6 and playwright-core 1.66.1.
Use a free loopback port 5173, git and tar. The script starts and stops Vite
itself and intercepts the API in Chromium. No cluster, login or hub is needed.

```sh
npm ci --prefix frontend --ignore-scripts
npm ci --prefix browser-runtime --ignore-scripts
export NODE_OPTIONS=--max-old-space-size=1024
export CHROMIUM=/path/to/chrome-headless-shell
export OUT="$(mktemp -d)"
node tests/StartFilesProof/pictures.mjs 390 "$OUT"
node tests/StartFilesProof/pictures.mjs 1440 "$OUT"
```

Each command writes six PNGs to the chosen directory. It captures the page
before the change, the new attachment and the failed upload in light and
dark themes. The default comparison uses the parent hub commit 436db3cf.
If that commit is unavailable, supply a local revision from before the page
change as the third argument.

The proof tabs from the task into the picker, opens it with Enter, chooses
a file and checks that no upload occurred. It rejects the first upload,
checks keyboard focus, then opens a second tab during Retry or reload. Both tabs see
one successful upload. Cancel leaves no local copy. The first-turn proof covers the
real file service.

Before the new page screenshots, the proof holds the first IndexedDB open
callback during a save. A second tab clears the same account. Releasing
the callback must leave no recoverable file in memory or on disk.

The proof separately aborts the invalidation and the replacement write for
the first of two files. After a reload, the first slot must be empty and the second file
unchanged. Choosing the replacement again must restore just that slot.
