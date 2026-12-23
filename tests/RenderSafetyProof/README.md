# Render-safety proof (#748)

Checks that agent- and user-controlled content cannot run script in the web app: the
transcript, the Files preview and Mermaid diagrams, in real Chromium against the real backend.

- `rig.sh <pod-ip>` brings up Postgres, a rootless kube-apiserver, the branch's backend in OIDC
  mode and an HTTPS Vite origin (see the library skill `agenthub-real-main-ux-rig`).
- The payloads are `frontend/src/lib/render-safety.fixtures.js`, shared with the unit tests
  (`frontend/src/lib/render-safety.test.js`, `frontend/src/components/render-safety.test.js`).
  Each one, if it ever ran, would set `window.__xss` to its id; the proof reads that global.

Generated output (screenshots, results) is not committed.
