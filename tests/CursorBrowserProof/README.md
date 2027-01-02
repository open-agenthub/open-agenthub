# Cursor browser check

Run `npm ci` in both `agent-runtime/session-agent` and `browser-runtime`. From the repository root,
run with absolute paths to a local Chromium executable and the Cursor CLI of the
version in the runtime Dockerfile.

```sh
CHROMIUM=/path/to/chromium CURSOR_CLI=/path/to/agent node tests/CursorBrowserProof/check.cjs
```

The runtimes job runs the browser check with the Chromium it already installs.
For the additional CLI check, set CURSOR_CLI as above. The CLI uses a disposable
home without an account. It checks discovery, enabling and disabling the server,
and the mode, run and pod passed to the server. CHROMIUM_FLAGS accepts
space-separated local launch flags.

Cursor has no MCP call subcommand. In both paths an SDK client opens the generated
stdio entry for an interactive session and a routine. A loopback hub checks the
synthetic token and records the run and pod headers on every request. It forwards
`/session/browser/page` to the supervisor's real PageTools and PageText in process.
Only PageTools receives the Chromium address. Returning a 404 to select the old
direct connection would miss a broken route. The proof checks the instructions,
action sequence and the changed button label after a click.

This covers the page handler. The deployed hub, browser pod transport and
approval of an individual tool by a signed-in model are outside this check.

Run `node --test test/cursor-browser.test.js` in `agent-runtime/session-agent` for the
installation switch, blocked and missing servers, restored configuration and policy.
