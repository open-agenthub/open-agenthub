# File prompt proof

Use a disposable session-agent running a pinned CLI with a local model fixture,
no provider credentials, an empty prompt and the synthetic files already materialized
in its workspace. Start Vite on loopback port 5987. From the repository root run

```sh
LOCAL_FIXTURE=yes AGENT=Claude PORT=17694 FILES=/workspace/files WIDTH=390 \
  node tests/FilePromptProof/browser.cjs one.png two.png
```

PLAYWRIGHT can point to playwright-core and CHROMIUM to the browser executable.
SHOT optionally names a screenshot outside the repository. The harness mounts the
real terminal pane and directs its socket to the local fixture. Check the recorded
model request and native user turn as well as the single Enter assertion. Repeat with
a 4000×4000 PNG, a PNG plus a CSV, and a CSV alone at 390 and 1440 pixels.
