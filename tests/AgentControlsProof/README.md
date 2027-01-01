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
