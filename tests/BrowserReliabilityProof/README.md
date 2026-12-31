# Browser reliability proofs (#236, #237, #240)

The browser scripts run against the browser runtime's real `entrypoint.sh` with the image's distribution Chromium,
Xvfb and x11vnc, rootless in a session pod (skill `rootless-image-chromium-xvfb-rig`). The rig
must also run what the packages' postinst steps do in the image (`update-mime-database`,
`glib-compile-schemas`): without them GTK's file dialog aborts Chromium, which the image never
does.

| Script | Issue | What it checks |
|---|---|---|
| `windows.mjs <playwright-core dir>` | #236 | Top-level window count after a `target=_blank` link, a plain `window.open`, a popup with window features, a Shift+click on a link, CDP `Target.createTarget` with and without `newWindow`, and that an OAuth-style popup still reaches its opener. |
| `mcp-click.mjs <session-agent dir> <browser dir>` | #237 | Drives the real `agent-runtime/browser/server.mjs` over stdio, as an agent CLI does, through clicks that navigate slowly, hang the renderer, close the page, detach the element, open popups, swap the renderer process, churn iframes, download, open the file chooser, raise dialogs, and kill the browser mid-click (`PROOF_SCENARIOS=kill`). After each it calls `browser_navigate` and records whether the call is answered and whether the transport is still open. |
| `PodGoneProof/` | #240 | The real `KubernetesBrowserService` and `KubernetesBrowserClusterClient` against a real kube-apiserver (skill `rootless-kube-apiserver-admission-proof`, kubeconfig in `~/.kube/config`). Without a kubelet, the program marks each browser pod Running and Ready itself, then evicts the pod (phase Failed, the object stays) and deletes it under a Running lease, and records `browser_status` and `browser_start` after each. `dotnet run -p:BackendDir=<worktree>/backend` builds it against main or the branch. |
| `fixtures.mjs` | — | Fixture pages and a stand-in for the backend's `/internal/sessions/{id}/browser` route. |

`windows.mjs` connects to `http://127.0.0.1:9223`, the CDP port the entrypoint gives Chromium.

`mcp-click.mjs` with `PROOF_SCENARIOS=freeze` or `kill` and `PROOF_REPLACEMENT_CDP` set to a second
running browser stands in for a replaced pod: the first browser is stopped (SIGSTOP leaves its
sockets open, as a vanished pod does) or killed mid-click, and the stand-in backend then hands
`browser_start` the second endpoint. A browser resumed after SIGSTOP stays degraded; start a
fresh one before the next run.

### Compare page tools with the same browser

Install dependencies in browser-runtime and agent-runtime/session-agent. From the repository root,
set AGENTHUB_TEST_BROWSER_EXECUTABLE to a Chromium executable on a display. Run
`node tests/BrowserReliabilityProof/compare.mjs --direct` and then
`node tests/BrowserReliabilityProof/compare.mjs`. Each starts a fresh browser, its supervisor,
a local hub stand-in and the real tool process. The first emulates a hub without the page route.
Compare the snapshot lines after removing the elapsed milliseconds (second column).
The fixture origin varies by run and is normalized. Check that the clicks and following navigations
succeed in both runs. These times include local transport, not a cluster round trip.

### Page tools through the hub

Use the same dependencies and display as above. From the repository root run
`dotnet run --project tests/BrowserReliabilityProof/PageHub` and wait for port 5189.
In another shell run `node tests/BrowserReliabilityProof/page-hub.mjs`, then stop
the local hub. The supervisor uses port 6081. Use an isolated test environment.

This runs two real tool processes, the hub controller, request authorizer and
runtime client, the supervisor and Chromium. The session store, pod identity and
lease lookup are fixtures. Both leases intentionally have the same address.
The proof checks that the session and lease must both match. It times a large
snapshot alongside an edit from the viewer's page, stalls one tab for the full
navigation timeout, then restarts the browser during another navigation. It
requires the interrupted call to fail and the next navigation to start a fresh connection automatically.

Set `PROOF_ALTERNATE=1` for compare.mjs without --direct to alternate between
a hub that has the page route and one that returns 404. Four consecutive
snapshots must succeed after negotiation.
