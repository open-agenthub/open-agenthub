# Session-only effort in real terminals

Use the PTY setup from ../ModelSwitchProof with the current image pins, a clean environment
and no account. Set CLAUDE_BIN to the absolute Claude executable. Use separate output
directories outside the checkout. Run one CLI at a time from the repository root.

```sh
START_MODEL=opus EXTRA_ARGS='["--effort","low"]' node tests/ModelSwitchProof/cli-switch.mjs claude '[{"wait":3400},{"efforts":["medium","high","xhigh","max","low"]}]' "$HOME/proof-claude"
START_MODEL=gpt-6-sol EXTRA_ARGS='["--model","gpt-6-sol","-c","model_reasoning_effort=\"low\""]' node tests/ModelSwitchProof/cli-switch.mjs codex '[{"wait":3400},{"efforts":["medium","high","xhigh","max","ultra","low"]}]' "$HOME/proof-codex"
```

The test drives the production picker with a fixed catalog and the real CLI screen. Each
selection needs a new session-only confirmation. Claude's settings must be byte-identical
after every selection. The fixture supplies a local provider and no real credentials.
