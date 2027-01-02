# Browser operation and security

Open AgentHub provides a visible Chromium browser as a built-in, local stdio MCP server
named `agenthub_browser`. The browser is lazy: a session consumes no browser CPU or memory
until its agent calls `browser_start`. Exactly one browser lease and browser pod may be
active for a live session.

The browser desktop appears on the left of the session view after startup. Desktop layouts
use a resizable split and narrow layouts use tabs. The user and agent interact with the same
desktop. There are intentionally no manual browser start or stop controls in the UI; the
user asks the agent when a browser is needed.

## MCP tools

The managed MCP registration cannot be replaced by the MCP JSON stored in the hub. A project's own file is another matter in
Cursor sessions: an `agenthub_browser` entry in its `.cursor/mcp.json` takes the place of ours
([`agent-capability-prompt.md`](agent-capability-prompt.md#a-project-that-uses-a-reserved-name)). It exposes:

- `browser_start`, `browser_status`, and `browser_stop`
- `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_download_status` and `browser_type`
- `browser_screenshot`, `browser_tabs`, and `browser_dialog`

With auto-approve off, autonomous policies must explicitly allow
`mcp__agenthub_browser__*` or the required exact tool names. Cursor also accepts
`agenthub_browser:browser_snapshot` for a single tool. Loading a server does not
grant permission to call its tools.

## Authentication and network boundaries

Knowing a session ID is insufficient to create, inspect, or stop a browser. Every internal
browser lifecycle request must include the session callback token in `X-Agent-Token`.
The backend also resolves the TCP peer address and accepts the request only when it is the
IP of the exact, currently Running pod named for that session. Forwarding headers do not
participate in this decision. A foreign pod that copies public session labels is rejected,
even if it obtains the callback token.

When a lease is created, the backend creates dynamic NetworkPolicies for the exact
agent/browser pair:

- CDP on TCP 9222 is allowed only from the exact source IP of the bound Running
  agent pod; copied labels and a stolen callback token do not grant CDP access.
- websockify/RFB is allowed only from the Open AgentHub backend. Users connect through the
  authenticated session or shared-session WebSocket proxy; the browser pod is never
  exposed by an ingress or public Service. Viewer traffic uses a dedicated server-enforced
  view-only RFB endpoint. Active browser sockets are reauthorized every two seconds so a
  revoked link or downgraded collaborator loses the existing channel.
- Browser egress is limited to DNS, HTTP, HTTPS, the backend cookie-checkpoint endpoint,
  and explicitly configured extra ports.

The hub and browser derive a viewer token for each start using HMAC-SHA256 with the
lease hash and a fixed viewer label. This keeps the viewer connection independent of
the callback credential without storing another secret. The hub supplies the token in
a header for both viewer modes and supervisor operations. Only the health check is
exempt. Both services refuse requests with an Origin header. The viewer connects to
the display through private Unix sockets.

A **run of a scheduled session** has no pod of that name. It is accepted when the CronJob lists exactly
one live Job, that Job has exactly one running agent pod, and the pod has the request's address and
this session's token. Its policies select the pod by the Job's UID instead of an address, because
the next run can get the same address. [`scheduled-browser.md`](scheduled-browser.md) has the rules
and the reasons.

Browser resources carry a random lease-generation label, and lifecycle operations are
serialized across backend replicas with a PostgreSQL advisory lock. Conflicting or stale
generations are rejected and cleaned.

Both the agent and browser pods disable service-account token mounting. The browser runs
as non-root with privilege escalation disabled, all Linux capabilities dropped, a
read-only root filesystem, and the RuntimeDefault seccomp profile.

Public session responses expose only browser phase, screen size, and a non-secret failure
code. They never expose callback or lease tokens, pod IPs, CDP URLs, presigned URLs, or
cookie contents.

## Clipboard

A viewer who may control the browser (owner, collaborator, or a collaborator share link) can
copy and paste text between their own clipboard and the remote page. Ctrl/Cmd+V, C and X over
the browser pane are taken out of the VNC stream; the frontend calls
`/api/sessions/{id}/browser/clipboard/{paste,copy}` (or the `/api/shared/{token}/…` twin), and
the backend relays to the browser supervisor on TCP 6081, which only the backend can reach.
The supervisor targets the front tab and the frame with native focus, and asks the browser
for both rather than the page ([`browser-reliability.md`](browser-reliability.md#which-tab-and-frame-is-in-use)).
This includes a field inside a frame. When it is not clear which one is in use, nothing is
pasted or copied.

The real browser regression runs paste, copy and cut over the supervisor HTTP route with
the initial blank tab still open, both CDP clients connected (the agent's with the agent
runtime's own playwright-core, so CI also needs `agent-runtime/session-agent` installed), and a
focused field inside a frame. CI runs it on a virtual display; locally run `npm test` in `browser-runtime` with
`AGENTHUB_TEST_BROWSER_EXECUTABLE` set to a browser executable and `DISPLAY` set to a
running X display. Without that executable setting, only this real browser test is skipped.

Paste inserts the text into the focused element with CDP `Input.insertText`. Copy reads the
selection of the focused frame, then lets Chromium run its own copy or cut command, so a cut
removes what it handed over and the page still sees the shortcut. Password fields yield
nothing, as they do for a native copy. Text is limited to 256 Ki characters and never logged.

The alternative was the RFB clipboard that x11vnc and noVNC already speak. It was rejected
because x11vnc sends every change of the X selection to all connected viewers, the view-only
endpoint included, so a copy made by one user would reach everybody watching. Both x11vnc
processes therefore run with `-nosel`, and the clipboard travels only per request, after the
same access check as keyboard input.

Text only: images and rich formats are not carried. Paste reads the local clipboard from the
browser's paste event, which needs no permission; only when the browser raises none is the
Clipboard API asked. Copy writes through the Clipboard API, and where the browser refuses
(insecure origin, denied permission) the pane says so instead of failing silently.

## WebGL

A browser pod has no GPU, and none is requested. Pages still get WebGL 1 and 2: Chromium is
started with `--enable-unsafe-swiftshader`, which lets it render WebGL on the CPU with the
software rasteriser bundled in its own package (reported to pages as
`ANGLE (…, Vulkan 1.3.0 (SwiftShader Device …), SwiftShader driver)`).

Without the switch, `canvas.getContext('webgl')` and `getContext('webgl2')` return `null`.
Chromium finds only the software OpenGL that the virtual X server brings along, runs its GPU
process on it, and blocklists WebGL there (`WebGL1 blocklisted` / `WebGL2 blocklisted` in the
pod log, `WebGL: Disabled` on `chrome://gpu`). Earlier versions then fell back to the bundled
rasteriser on their own; current ones do so only when asked. No library was missing — the
rasteriser and its Vulkan loader manifest are part of the pinned Chromium package for both
architectures, and the image build now fails if they ever are not.

### What "unsafe" means here

The switch is named that way because the rasteriser compiles shaders — which any page can
supply — to machine code and runs it in Chromium's GPU process, and upstream no longer wants
that reachable from the web without a decision. The decision here:

- It adds attack surface, not privilege. A page that breaks the shader compiler gets code
  execution in a process of the browser pod. Chromium's own sandbox is already off in this pod
  (`--no-sandbox`: its namespace sandbox needs privileges the pod does not have, and granting
  them would weaken the pod), so a compromised renderer was never confined by it either.
- What confines both is the pod, and that is unchanged: non-root, no capabilities, no
  privilege escalation, read-only root filesystem, RuntimeDefault seccomp, no service-account
  token, and the lease's NetworkPolicies. No device is mounted and nothing in the pod spec
  changes.
- What such a process can reach is what the [trust boundary](#trust-boundary) already assumes
  a hostile page may reach: the pages and cookies of that one session.

A deployment that would rather have no WebGL than this surface removes the switch from
`browser-runtime/entrypoint.sh` in its own image. There is no chart value for it.

### Cost

Only WebGL moves to the rasteriser. Compositing and raster of ordinary pages stay on the
software path they used before, so a page that never asks for a WebGL context costs what it
did. Measured with the image's Chromium on three cores, CPU time summed over all browser
processes:

| Start switches | Idle plain page, 30 s | Animated, scrolling plain page, 15 s |
|---|---|---|
| before (no WebGL) | 0.17–0.36 s | 1.8–2.0 s |
| `--enable-unsafe-swiftshader` | 0.22–0.41 s | 1.9–2.2 s |
| `--use-gl=angle --use-angle=swiftshader` | 0.20–0.35 s | 4.9–5.0 s |
| `--ignore-gpu-blocklist` | 0.31 s | 4.2 s |

A page that does draw pays for it: a full-canvas animated shader took about 0.2 cores at
300×150 and about 0.6 cores at 1280×720, at 55–60 frames per second. With the default limit of
one CPU, a heavy 3D scene will be slow rather than broken. Raise `browser.resources.limits.cpu`
for sessions that need more.

### Alternatives that were rejected

- **Leaving WebGL off.** Maps, charts, 3D viewers and many canvas libraries then fail with an
  error the agent cannot fix from inside the page, and the user watching the browser sees a
  blank widget.
- **`--use-angle=swiftshader` (with `--use-gl=angle`).** Also yields a context, and without
  the "unsafe" opt-in. But it puts *all* compositing and raster on the rasteriser, not just
  WebGL: 2.6 times the CPU on an ordinary animated page, paid by every session to serve the
  few pages that need WebGL. The shader compiler is exposed to pages just the same, so the
  nicer name buys nothing.
- **The system software OpenGL (llvmpipe) via `--ignore-gpu-blocklist`.** Works today, at 2.2
  times the CPU on ordinary pages for the same reason. It also depends on a library the image
  installs only as a transitive dependency of the X server, in whatever version the
  distribution carries, and the switch disables *every* blocklist entry, including those that
  exist for driver bugs. Installing a full system GL/Vulkan stack on purpose would grow the
  image for a renderer Chromium does not test against.
- **GPU passthrough.** It would need GPU nodes, a device plugin, a device mounted into a pod
  that runs untrusted web content, and a scheduler constraint on a pod meant to start anywhere
  within seconds. A kernel GPU driver is a far larger surface than a userspace rasteriser, and
  the feature would silently differ between nodes.

`browser-runtime/test/entrypoint.test.mjs` pins the switch and refuses the two CPU-heavy ones;
`browser-runtime/smoke.ps1` draws with WebGL 1 and 2 in the built image, read-only and as uid
1000, and checks the pixel.

## Cookie persistence

When S3-compatible storage is configured, the browser supervisor periodically checkpoints
cookies and makes a final best-effort checkpoint during shutdown. It restores valid
cookies before the browser becomes ready. Without S3, browsers still work and start with a
clean cookie jar.

The object key is:

```text
sessions/{owner-hash}/{sessionId}/browser-cookies.json
```

The versioned JSON object contains only a cookie array with Playwright cookie fields such
as name, value, domain, path, expiry, HTTP-only, secure, and same-site attributes. It does
not contain browsing history, cache, downloads, local/session storage, passwords, or a
Chromium profile. The backend enforces a 1 MiB default maximum.

The browser saves cookies only once it knows what was stored. If the hub or the storage does not
answer during the restore, answers with an error or sends something that is not a cookie state,
the supervisor tries again, up to four times within 20 seconds. After that the browser starts
without the cookies and saves none until it is stopped, neither periodically nor at the stop, so
the stored sign-ins are still there for the next start. The pod log says so. Before, such a
browser started with an empty jar and its first checkpoint replaced the stored one: a short
outage signed the session out everywhere. The cost is that a sign-in made in that browser is not
kept; `browser_stop` and `browser_start` try the restore again.

A single cookie Chromium refuses is left out; the others are restored. If it refuses all of them,
the restore has failed and nothing is saved. A browser that started while the hub had no object
storage saves nothing either, even if storage is configured while it runs.

The restore ends at its time limit: reading stops, and no further cookie is added. A cookie call
already sent to Chromium cannot be recalled, so the browser is not reported ready until that call
has returned, and the start fails if it does not return within five seconds. Otherwise the cookies
could arrive in a page somebody is already using. Chromium's own start and the restore share 70
seconds, and the restore gets at most what is left. With a limit each, the two could together pass
the 90 seconds the hub waits (`browser.startupTimeoutSeconds`), and it would delete a browser that
was about to be ready. The supervisor does not know the configured value: set below about 80
seconds, a slow start can still be cut off.

Rejected:

- **Restoring late, once the storage answers.** By then pages have set cookies of their own, and
  mixing two states of one site can break both.
- **Not starting the browser.** Many pages need no sign-in.
- **Replacing state that stays unreadable after it was read again.** A maintenance page with status
  200 looks the same as a broken object, and lasts longer than the retries. The stored sign-ins would
  be lost to an outage once more.

### Removing a broken object

The cost of never replacing unreadable state is that an object that really is broken stays, and the
browsers of that session save nothing. The pod log then repeats `stored cookie state is not
readable` or `response exceeds configured size limit` at every start, while the storage is healthy.
The second line can also mean that `browser.cookieStateMaxBytes` was lowered; raising it again keeps
the cookies. Otherwise an administrator deletes the object. The session loses its website sign-ins:

1. Stop the browser of the session (`browser_stop`).
2. Find the object, using the session ID in place of `<session-id>`, and look at it before deleting:

   ```bash
   aws s3 ls --recursive "s3://<bucket>/sessions/" | grep "/<session-id>/browser-cookies.json"
   aws s3 rm "s3://<bucket>/sessions/<owner-hash>/<session-id>/browser-cookies.json"
   ```

   Add `--endpoint-url` for storage of your own. The object holds sign-ins, so do not copy it into a
   ticket.
3. Start the browser again. It finds nothing stored and saves from then on.

### A missing object

A 404 from the storage means that nothing is stored: the browser starts clean and saves. S3 answers
403 instead of 404 when the credentials may not list the bucket. A new session's browser then never
saves, so the hub's credentials need that permission. A 404 for any other reason, such as a wrong
bucket name behind a proxy, cannot be told apart from a missing object.

The browser pod receives short-lived presigned GET/PUT URLs, not S3 credentials. Cookie
state survives browser stop, session pause, and resume. Deleting the session removes the
cookie object; duplicating a session does not copy it.

Cookies may represent authenticated web sessions. Production deployments must enable
encryption at rest for the S3 bucket, restrict bucket and backend access, configure
appropriate retention, and protect backups accordingly.

A browser of a scheduled run neither restores nor saves cookies. It gets no address for the storage,
and the backend refuses to issue one for its lease.

## Scheduled runs

A run gets a browser only if the owner of the scheduled session has allowed it there; the default is off.
Nobody watches a run, and a page can try to instruct the agent, so allow it for sites you trust.
Every run starts signed out. The agent is told not to solve a captcha or guess a code, and to begin
its last message with "Stopped at a sign-in:" when it cannot go on. With `browser_blocked` it ends the run
as failed. That is an instruction, not a guarantee: without the call such a run counts as finished.
The reason shown to people is a fixed text with the host name of the page, never text from the agent or the page.

`browser.scheduled.enabled=false` switches it off for the whole instance and stops running ones within
minutes. `browser.scheduled.maxRunning` limits how many runs have a browser at the same time: every
one reserves the memory below next to its agent pod, and routines tend to start at the same minute.

## Helm configuration

The feature is enabled by default but remains resource-free until used:

```yaml
browser:
  enabled: true
  image:
    repository: ghcr.io/open-agenthub/open-agenthub/browser
    tag: ""
    pullPolicy: IfNotPresent
  resources:
    requests: { cpu: 250m, memory: 512Mi }
    limits: { cpu: "1", memory: 2Gi }
  screen: 1440x900
  startupTimeoutSeconds: 90
  cookieCheckpointSeconds: 60
  cookieStateMaxBytes: 1048576
  extraEgressPorts: []
  scheduled:
    enabled: true
    maxRunning: 5
```

An empty image tag follows the chart/application tag. Set `browser.enabled=false` to remove
the MCP registration, browser-specific RBAC, and browser NetworkPolicy orchestration.
`extraEgressPorts` should remain empty unless a trusted workload needs another destination
port.

## Diagnostics

Start with the public browser summary and Kubernetes events:

```bash
kubectl -n <sessions-namespace> get pod browser-<session-id> -o wide
kubectl -n <sessions-namespace> describe pod browser-<session-id>
kubectl -n <sessions-namespace> get networkpolicy -l agenthub.dev/session=<session-id>
kubectl -n <control-namespace> logs deployment/<release>-backend --since=15m
```

Common failure codes:

- `pending`: scheduling or image startup has not completed. Inspect Pod conditions and
  events.
- `image_pull`: verify the browser repository/tag and `imagePullSecrets`.
- `unschedulable`: increase cluster capacity or reduce browser requests/limits.
- `browser_runtime_outdated`: the run does not say which one it is, because its runtime is too old. Update the routine's
  runtime, or rebuild its own image on a newer one.
- `browser_limit_reached`: as many scheduled runs as `browser.scheduled.maxRunning` have a browser. The run
  can try again.
- `browser_previous_stopping`: the browser of the previous run is still there after 55 seconds. Look at
  why its pod does not end, for example a node that no longer answers.
- `browser_run_blocked`: the agent reported a sign-in, a code or a captcha that makes the run's task impossible.
  The run gets no browser any more; the next one does.
- `cdp_unavailable`: Chromium did not become reachable; inspect browser pod logs and the
  session-scoped CDP policies.
- `vnc_unavailable`: inspect Xvfb/x11vnc/websockify startup and confirm backend-to-browser
  policy selection.

A noVNC disconnect does not stop Chromium. The UI reconnects independently, and the agent
can use `browser_status` to inspect lifecycle state. Session pause, completion, deletion,
or `browser_stop` removes the pod and its dynamic policies; reconciliation also cleans
orphans.

## Trust boundary

The browser executes untrusted web content and the agent can read and manipulate its
pages, cookies, and downloads during the live session. Only use trusted prompts, MCP
policies, repositories, and collaborators when the browser holds authenticated sessions.
NetworkPolicy limits reachability but does not make browser content or cookies secret from
the agent controlling that session.

## Startup warning

The browser image sets `CommandLineFlagSecurityWarningsEnabled` to false. The viewer
cannot change the pod's launch arguments. Removing them would break startup or
software WebGL. This policy suppresses command-line warnings, including those for
future flags, so review new arguments when changing the entrypoint. It leaves
certificate verification and the isolation model unchanged.

Mount only the optional CA policy file read-only. Replacing the whole directory
would hide the image policy whenever an operator supplied a CA.
