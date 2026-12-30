# Cursor browser check

Install the runtime dependencies in `agent-runtime/session-agent`. From the repository root,
run with absolute paths to a local Chromium executable and the Cursor CLI installed by
the runtime Dockerfile. Record the CLI version because the installer tracks latest.

```sh
CHROMIUM=/path/to/chromium CURSOR_CLI=/path/to/agent node tests/CursorBrowserProof/check.cjs
```

The script uses a disposable home and no account. It checks discovery and server approval.
Omit CURSOR_CLI to repeat only the browser check. CHROMIUM_FLAGS accepts space-separated
local launch flags. The browser server connects to real Chromium over CDP. A loopback
callback stands in for browser provisioning and checks a synthetic token. The CLI has
no MCP call subcommand, so a stdio client exercises the generated entry. This does
not verify a model's tool approval prompt or a deployed browser pod.

Run `node --test test/cursor-browser.test.js` in `agent-runtime/session-agent` for the
installation switch, blocked and missing servers, restored configuration and policy.
