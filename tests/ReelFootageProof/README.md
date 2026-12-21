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
