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

## Through the hub

Set `AGENTHUB_TEST_POSTGRES_CONNECTION_STRING` to a disposable database at
127.0.0.1 with permission to create a schema. Leave port 6081 free in an
isolated test environment. From the repository root run

```sh
dotnet build tests/BrowserDownloadProof
node tests/BrowserDownloadProof/flow.mjs
```

This runs the browser MCP server over stdio, Chromium, the supervisor,
Kestrel with the production controllers and Files service, and PostgreSQL.
Local stand-ins replace the cluster, identity checks and object storage.
An inline PDF in a separate tab and a form POST delayed by 11 seconds both
use chunked responses. Two more PDFs come from page-generated blob and data
links. The proof checks the bytes at all four returned paths,
including distinct directories for identical names. It removes its temporary
schema and files on exit.

The proof sets a 1 KiB document limit. A 1,025-byte export must produce
`file_too_large` with that exact configured limit and no Files ID.

For the separate-window check, add `--return` after the output directory in
the screenshot command. At 390 px the script opens the window at desktop
width first, then resizes it because Pop out is hidden on phones. The test
uses Enter to request another download while the slot is busy.

Use `--navigation` instead of `--return` to capture the message after
a click opens a page instead of starting a download.

The separate-tab PDF cases in `browser-runtime/test/downloads.test.mjs`
need a browser with the built-in PDF viewer. Run them with a headed
Chromium and a display. The headless shell skips those cases.

The same flow checks browser_upload against a local portal. It selects a
downloaded Files document and a workspace file together via a visible button.
A test-only identity header switches between the session owner and another
account on the loopback host. Check the masked names, one decision per
selection, no files after decline or a same-size edit, and exact bytes after
approval. The fixture uses no external chat or web service.

Use --upload with screens.mjs to check the owner decision card at both widths and themes.

Pass `--slow-owner` to flow.mjs to time out a waiting client, approve
after 62 seconds and verify that the field stays empty until the next
status call. Repeating the status must return the same outcome.

For the local path handoff, run
`taskset -c 0 node --test browser-runtime/test/upload.test.mjs` with
`AGENTHUB_TEST_BROWSER_EXECUTABLE` set. Pick an allowed CPU if CPU 0 is
unavailable. On a headed build start a display first. The test measures
50 MiB including staging, checks both selections from the page after a
delay, and checks that document replacement frees their storage.

The end of the flow intercepts local fixture pages for two HTTPS origins.
It exercises the owner decision, transfer on another path of the same
site, the visible receipt, a page redirect, a different port and removal
before delivery. The browser never needs a portal account.

The last stage changes the local fixture to a routine with one website.
The fixture supplies the Job and pod identity. The real tool writes from
its own fresh output directory and the page reads the selected bytes.
A Files ID, workspace path and another port must all be refused immediately.
The PostgreSQL run report tests cover the separate completion step.

Use `--routine` with the layout and screenshot instructions above to check
the routine editor. Compare the parent branch with this branch. The proof
checks the Save button at both widths and tabs to the new field.

The routine stage also uses a single-file field with two files, navigates
away from a snapshot, opens an intercepted local HTTP example and holds
another claim in flight. Check each refusal through both registration and
the status call. Taking another snapshot without navigating can preserve
the same reference and is not a test of a changed document.

The routine layout fixture supplies a conflict on Save so that the edited
and saved websites can be compared on both screen sizes. The separate
PostgreSQL task race test checks the actual update and Job template.
