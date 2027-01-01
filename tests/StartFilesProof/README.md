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

## New task page

Serve the frontend locally with the development server. Set `UI` to the server
origin, `PLAYWRIGHT` to the local playwright-core package and `CHROMIUM` to
the browser executable. Use a directory outside the checkout for the images.

```sh
node tests/StartFilesProof/page.cjs after "$OUT"
```

With a frontend from before the change, use `before` instead. The page proof
uses a local API stand-in. It rejects the first file transfer, reloads the
application and checks that the original bytes arrive on the second attempt
with only one request to create a task. It captures both themes at phone
and desktop widths. The first-turn proof above covers the real file service.
