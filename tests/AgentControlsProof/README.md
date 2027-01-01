# Session actions and project settings

Run from the root with a local Chromium executable in CHROMIUM. Use an output
directory outside the repository. The local fixture runs on port 5173 with
sample responses. It opens the real session menu and mounts the settings dialog.

```sh
npm ci --ignore-scripts --prefix frontend
npm ci --ignore-scripts --prefix browser-runtime
node tests/AgentControlsProof/pages.mjs /tmp/controls-after
```

For baseline pictures copy this proof directory to the base checkout and append
`--before` with a different output directory. Compare 390 and 1440 widths in
both themes. The after run uses Space to change the project setting and checks
the label height, horizontal fit, Save position and reason in the menu.

## Restoring a real conversation

Use a disposable Linux environment with cgroup v2, the session image's Node
dependencies at /opt/session-agent/node_modules and the pinned provider CLIs
in one bin directory. The proof uses a local model and synthetic credentials.
It runs one CLI at a time, saves state to a loopback service, starts with a
fresh home and checks the conversation sent with the follow-up. A terminal
that only looks like the right chat would miss this check.

```sh
export R=$(mktemp -d)
export CLI=/path/to/bin
bash tests/AgentControlsProof/layout.sh
node tests/AgentControlsProof/restore.mjs claude current
node tests/AgentControlsProof/restore.mjs codex current
node tests/AgentControlsProof/restore.mjs opencode current
node tests/AgentControlsProof/restore.mjs openclaw current
```

For Claude and Codex repeat with `legacy` to omit the checkpoint manifest,
`clear` to begin a new conversation before saving and `reminder` to hold
the continued turn open while checking that an idle pause gets HTTP 409.
For Codex's reminder check, place a proot executable at `$R/proot` so its
managed hook configuration applies only to the test process. Claude's
`convert` case restores an autonomous run as interactive. Cursor is covered
by driver tests only. Keep the scratch directory outside the checkout.
