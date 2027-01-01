# Browser downloads

Run the browser runtime tests with a local Chromium executable in
`AGENTHUB_TEST_BROWSER_EXECUTABLE` and a display. Install the dependencies in
`browser-runtime`, `agent-runtime/session-agent` and `frontend` with
`npm ci --ignore-scripts` in each directory first.

From the repository root, run `node tests/BrowserDownloadProof/layout.mjs`,
then `node tests/BrowserDownloadProof/screens.mjs after /path/to/output` in a
second shell. The first script serves a copy of the frontend on loopback.
It mounts the real workspace, timeline and grant components with a local
display fixture and sample API responses. The second checks keyboard use,
target sizes and viewport fit, then captures the two widths and themes.
For comparison, pass a previous checkout's frontend/src as the first
argument to layout.mjs and use `before` in place of `after`. Stop the fixture
with SIGTERM. Keep the output outside the checkout.

The local HTTP portal and real browser transfers are in
`browser-runtime/test/downloads.test.mjs`. They run without a portal account.
The database test `BrowserDownloadTests` needs PostgreSQL. The stdio test
`agent-runtime/session-agent/test/browser-download.test.js` covers the local
file copy with a temporary Files directory.
