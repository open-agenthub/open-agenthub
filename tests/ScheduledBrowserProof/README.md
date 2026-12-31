# A browser in every run of a routine

Proof for #785, step B2 ([`docs/scheduled-browser.md`](../../docs/scheduled-browser.md)). Three programs, each against
the real thing for its part.

| Program | Real | Played by the program |
|---|---|---|
| `Program.cs` | kube-apiserver with the CronJob and Job controllers, PostgreSQL, the hub's browser service, cluster client, run check and reconciler | the kubelet: phase and address of pods, the end of a run |
| `browser.mjs` | Chromium and `browser-runtime/supervisor.mjs` | the hub, a site with a sign-in |
| `sign-in.mjs` | Claude Code with its account, the browser server and the texts of a run, Chromium | the hub, a site that asks for a code |

```bash
export KUBECONFIG=/path/to/kubeconfig   # of a disposable API server, never a cluster in use
export AGENTHUB_TEST_POSTGRES_CONNECTION_STRING="Host=127.0.0.1;Username=postgres;Database=postgres"
dotnet run --project tests/ScheduledBrowserProof      # up to 2:30 min: 55 s for a browser that does not stop,
                                                      # and up to a minute until the next run of a CronJob can start

(cd browser-runtime && npm ci --ignore-scripts); (cd agent-runtime/session-agent && npm ci --ignore-scripts)
export AGENTHUB_TEST_BROWSER_EXECUTABLE=/path/to/chrome
node tests/ScheduledBrowserProof/browser.mjs https://www.example.com    # memory on each page given
node tests/ScheduledBrowserProof/sign-in.mjs          # uses the signed-in Claude account, one short task
node tests/ScheduledBrowserProof/sign-in.mjs limit    # the hub refuses the browser
```

`Program.cs` makes its own namespace and schema and removes both.

Not covered: that a network plugin enforces the policies, that a kubelet ends the browser at its deadline, a lost
node, and the other agent CLIs' wording of a sign-in that stopped them. `browser.mjs` measures Chromium alone,
without the X server, VNC and the supervisor that share the pod's limit.
