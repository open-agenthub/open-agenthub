# One start, one session (#946)

Checks [session creation](../../docs/session-creation.md) in Chromium against the real hub, PostgreSQL and a real
kube-apiserver. The page talks to the hub through a small proxy inside `proof.mjs` that really breaks connections, so the
hub sees the sender leave while the session is being created.

It checks: a plain start; a connection cut once the session is stored (the page finds it, the pod is still created); a
request that never arrives, then pressed again; a form changed after an unknown start; Cancel while the project is
created; Cancel after the request at 390 and 1440 px (focus, button sizes, Open session); six equal requests at once; 409 and 410;
a reload during a start, with and without a session, in both sizes and themes; the same text again right after a reload; half a
200 followed by 500 while asking; a routine whose CronJob the cluster answers with 500 once or for longer, without an answer, or with 403.

A second proxy in `proof.mjs`, on port 18001, stands between the hub and the API server and spoils those CronJob answers.

Needs PostgreSQL with an empty UTF-8 database, a kube-apiserver with the namespace `agenthub-sessions` and the service
account `agenthub-agent`, and `npm ci` in `frontend`. `HUB_HOME` is a directory whose
`.kube/config` has the server `http://127.0.0.1:18001` and a token the API server accepts.
`DP_CERT` and `DP_KEY` are any self-signed certificate and its key. Ports 8080, 8081,
5173 and 18001 must be free.

```sh
HUB_DLL=<repo>/backend/bin/Debug/net10.0/AgentHub.Api.dll HUB_HOME=<dir> PG=<connection string> DP_CERT=<pem> DP_KEY=<pem> \
  KUBECTL=kubectl KUBECONFIG_ADMIN=<kubeconfig> CHROME=<chromium> PLAYWRIGHT_FROM=<dir with playwright-core>/ OUT=<dir> node proof.mjs
```

It takes about three minutes. Screenshots go to `OUT`, never into Git.

Not shown: a kubelet (pods stay pending), object storage, and a hub from before the key during an update.
