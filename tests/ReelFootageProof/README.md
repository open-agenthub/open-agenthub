# Walkthrough footage of the getting-started guide

Records the guide as continuous video (phone 1080×1920 and desktop 1920×1080, light theme) on the
real backend rig of `tests/OnboardingProof`, for social video edits. No product code is involved.

| Script | What it does |
|---|---|
| `reset.sh <pod-ip>` | fresh database, no session objects on the kube-apiserver, backend restarted, so the next user is new and the guide opens by itself |
| `record.cjs` | signs in off camera, then records the journey: goal → demo confirmation → demo session → Needs you → answer → ready-made task (weekday note, Edit this task) → where to find the answer → Home → team step → Done. Writes frames plus `frames.json` with a timestamped step list |
| `encode.mjs <dir> <name> [ffmpeg]` | constant-rate 30 fps H.264 from the timestamped frames |
| `drive.cjs` | persistent driver for exploring screens before a take |

## Run

Bring up the rig as in `tests/OnboardingProof/README.md` (database `reel`; kube-controller-manager
with `job,cronjob`), then:

```sh
./reset.sh $IP
NODE_PATH=/opt/session-agent/node_modules CDP=http://<browser-pod>:9222 UI=https://$IP:5173 \
KUBE_URL=https://127.0.0.1:16443 KUBE_TOKEN=admintoken NODE_EXTRA_CA_CERTS=<k8s rig>/ca.crt \
VARIANT=phone OUT=$HOME/rig/take/phone USER_NAME=carol node record.cjs   # SHORT=1: up to the answer
node encode.mjs $HOME/rig/take/phone footage-phone <ffmpeg>   # ffmpeg-static@5.2.0 has libx264
```

## Choices that matter

- **Screenshots, not `Page.startScreencast`.** The session browser sends screencast frames at
  CSS size (390×693 for the phone), far below 1080p. `Page.captureScreenshot` gives device pixels,
  about 10 frames per second during activity, so scrolls are slow (1.2 s, eased) to read smoothly.
- **One capture at a time, paused for each tap or click.** A touch or mouse event dispatched while a
  screenshot is in flight was lost (the page stayed on the goal chooser); with two or three
  captures in flight a capture also hung. A tiny screencast runs alongside only to keep the
  compositor producing frames: without it the first dispatched touch never returned.
- **What is not real is marked on screen.** The rig has no kubelet, so the demo session stays
  "Session starting", and its question is posted with the session's callback token (as the in-pod
  MCP server does) instead of by a live CLI. A "DEMO · …" pill covers exactly those stretches.
  The tap ripple, the desktop pointer and the pill are recording overlays, not app UI.
- The sign-in page is the identity fixture's, not the product's, so it stays off camera.

## Creator clips A, B, C (release v1.37.1)

Three click-throughs on a **release tag**, not main: check the tag out into its own worktree, run
`tests/ComposerStopProof/rig.sh` from there, and record with the scripts below from this branch.

| Script | What it does |
|---|---|
| `backend-release.sh <ip> <tag checkout> <version>` | restarts the backend with `AGENTHUB_VERSION`, so the sidebar says "v1.37.1" instead of the local build's "dev" |
| `reel-lib.cjs` | the recorder of `record.cjs` as a library (capture loop, paused taps, word-by-word typing, eased scrolls) plus the label strip |
| `record-a.cjs` | A: blank New session → brief → Claude + saved key → auto-approve → Start → the agent's question in Needs you, answered on Home → result |
| `live-reel.sh <tag checkout> <id>` / `live-reel.mjs` | A's and C's agent: the tag's own session runtime and the CLI version the tag pins, against a local test model; the question goes through the real in-pod `agenthub_sessions` MCP server (`decision_request`) |
| `record-b.cjs` | B: ready-made task → Every weekday → New session with the time zone field and next run → [brackets] filled → Start → "waiting for its schedule" |
| `licence.sh <ip> <tag checkout> <version>` | C's local test licence: a throwaway copy with only the licence verification key replaced, built, restarted, licence activated |
| `licence-key.patch` | the exact source change licence.sh made for the recorded clip C (v1.37.1 has no configuration option for a test key); for reference only, never for a real build |
| `record-c.cjs` (`PART=owner` / `collaborator`) | C: alice shares her session with bob as Collaborator; bob reviews it and sends a follow-up the agent continues |
| `restrip.cjs <take> '<json>'` | re-renders a take's strip with other texts (C's collaborator take cannot be repeated on the same session) |
| `reset-user.sh <user>`, `stop-agent.sh`, `s3-stub.mjs` | retakes: stop the agent, delete the user's sessions, usage and guide state |

Choices that matter:

- **The label strip sits above the app, not on it.** A "DEMO" pill drawn on the page covered a tool
  row, "Jump to latest" or the cost card wherever it sat. The app gets the frame minus 26 CSS px, and
  `encode.mjs` lays the strip images over their time spans. The strip says who is on screen, "DEMO ·
  …" while test-model text is visible, and an optional marker ("Enterprise").
- **The question is real CLI execution in the test setup.** The pinned CLI loads `decision_request`
  through ToolSearch and the in-pod MCP server posts it to the backend, so Needs you and the answer
  path are the product's own. Only the model is local; its text is scripted, and the strip says so.
- **The release's Stop hook asks once whether to save a skill** after real work. The test model
  answers it in one line. Without that it repeated the summary, which looked like a duplicate reply.
- **Usage survives a deleted session**, so Home's "Top spend" listed an earlier take's session by its
  id. `reset-user.sh` clears the user's usage rows.
- **Deleting a session needs object storage**: without it the delete fails with a 500 and the session
  stays listed. `s3-stub.mjs` serves the rig's S3 port with an empty bucket.
- `encode.mjs` sets a 1:1 sample aspect ratio. Scaling 1919 px to 1920 px alone left 1920:1919,
  which some players and upload checks refuse.
