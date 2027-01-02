# Session-only effort in real terminals

Use the PTY setup from ../ModelSwitchProof with the current image pins, a clean environment
and no account. Set CLAUDE_BIN to the absolute Claude executable. Use separate output
directories outside the checkout. Run one CLI at a time from the repository root.

```sh
START_MODEL=opus EXTRA_ARGS='["--effort","low"]' node tests/ModelSwitchProof/cli-switch.mjs claude '[{"wait":3400},{"efforts":["medium","high","xhigh","max","low"]}]' "$HOME/proof-claude"
START_MODEL=gpt-6-sol EXTRA_ARGS='["--model","gpt-6-sol","-c","model_reasoning_effort=\"low\""]' node tests/ModelSwitchProof/cli-switch.mjs codex '[{"wait":3400},{"efforts":["medium","high","xhigh","max","ultra","low"]}]' "$HOME/proof-codex"
```

Repeat with PROOF_COLS=44 and PROOF_ROWS=24, then with 120 by 24. Repeat at 40 by 7
with two successive steps (medium, then high). A second renderer stays at the
phone size. The CLI must redraw the prompt there after each temporary resize. The advanced levels in
Codex briefly animate in place of the footer, so check the label after it settles.

The test drives the production picker with a fixed catalog and the real CLI screen. Each
selection needs a new session-only confirmation. Claude's settings must be byte-identical
after every selection. The fixture supplies a local provider and no real credentials.

Each PTY run first simulates a failure after opening the picker. It checks that Escape
returns to an empty prompt before starting the selections. The Claude proof seeds a
different default in the settings file.

For the page, run the frontend with Vite and set ORIGIN to its loopback URL,
PLAYWRIGHT_FROM to an absolute package.json next to playwright-core, and OUT to
an existing directory outside the checkout. Run `node tests/ModelEffortProof/browser.mjs`.
It uses fixture API and WebSocket responses. The before pictures omit the runtime
capability. It checks keyboard operation and the live value in both themes at 390
and 1440 pixels.
