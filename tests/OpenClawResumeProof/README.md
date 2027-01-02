# OpenClaw terminal restore

Run one case at a time from the repository root in an AgentHub session with
the runtime dependencies at /opt/session-agent/node_modules. Use a fresh
scratch directory for R. CLI contains the executable from the image pin.

```sh
export R=$(mktemp -d)
npm install -g --prefix "$R/install" --ignore-scripts --omit=optional openclaw@2026.7.1-2
export CLI="$R/install/bin"
bash tests/OpenClawResumeProof/layout.sh
for scenario in current other new account empty missing convert; do
  node tests/OpenClawResumeProof/restore.mjs "$scenario" || exit 1
done
```

The entrypoint paths are relocated to the scratch tree. The wrapper directs
the CLI to a loopback model. The real runtime saves through its drain route,
then a clean home restores through the entrypoint. Before typing anything,
the proof looks for the earlier exchange on the Workspace terminal socket.
The next model request must include that exchange. The other and new cases
change the chat or reset it first. The account case installs a synthetic profile through the local credential route and checks the in-place restart. No live accounts or external model are used.

The empty case pauses before a first message. The missing case removes the
transcript from a local copy before restoration. The convert case runs an
autonomous task to completion before opening the terminal. The other case
uses a chat name containing a space, a colon and an umlaut.

For conversion card pictures, run npm ci --ignore-scripts in frontend and
browser-runtime. Set CHROMIUM to a local browser executable. From the root run
`node tests/OpenClawResumeProof/pages.mjs /tmp/cards --before`, then repeat
without --before. The baseline uses 2b0ad43f. Both widths and themes use
local fixture data.
