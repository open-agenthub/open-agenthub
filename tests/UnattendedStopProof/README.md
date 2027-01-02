# Stop run in the conversation

Run the frontend dev server and set OUT to an empty directory outside this checkout.
Use a local installation of playwright-core with Chromium. If it is installed outside
the checkout, point PLAYWRIGHT_FROM to its parent project's package.json.

Run `node tests/UnattendedStopProof/browser.mjs --before` against the base checkout,
then omit `--before` against this branch. ORIGIN defaults to http://127.0.0.1:5173.
The script uses a fixture API and WebSocket to show a Collaborator in a routine.
It checks the phone and desktop button, keyboard cancellation and focus return,
the exact run and pod on confirmation, one submission per confirmation, a missed end between runs, and the final notice.
It writes screenshots under OUT in both themes. Do not commit the screenshots.

The HTTP fixtures do not stop a real process. Run the runtime tests in
agent-runtime/session-agent/test/stop-run.test.js for process and final-save behavior.
Run RunStopTests and RunReportTests with PostgreSQL for access checks, races
between replicas and completion notices.
