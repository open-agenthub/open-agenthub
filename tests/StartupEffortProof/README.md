# Thinking effort on the first unattended turn

Install the pinned CLIs as in ../ModelSwitchProof. Set CLIS to the directory containing
node_modules and CLAUDE_BIN to its node_modules/.bin/claude. From the repository root run
each command separately with a clean environment and no provider credentials.

    node tests/StartupEffortProof/run.mjs claude high
    node tests/StartupEffortProof/run.mjs codex high

The runtime driver builds the unattended command. A loopback provider checks the effort
in the first request carrying the task. This checks the command and wire format only.
The server tests exercise the catalog check and fallback separately.

For the New task form, start the frontend with Vite. Set ORIGIN to its loopback
URL, PLAYWRIGHT_FROM to the absolute path of browser-runtime/package.json with
dependencies installed, and OUT to an existing directory outside the repository.
Run node tests/StartupEffortProof/browser.mjs with Chromium installed. The fixture
API supplies a model list. The proof checks keyboard selection, focus, control
height, overflow and clearing the level on a model change at 390 and 1440 pixels
in both themes. Screenshots go to OUT.
