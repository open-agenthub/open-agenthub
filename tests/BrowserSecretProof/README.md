# Browser secret proof (#958)

Shows that a secret an agent types by its name reaches the website and nothing else: not the model, the
transcript, the archives, the database, a chat or a log. [The design](../../docs/design/browser-secrets.md) says why
it is built this way.

| Piece | What runs |
|---|---|
| Hub | the real `AgentHub.Api`, insecure dev sign-in, with PostgreSQL and S3-compatible storage |
| Kubernetes | a real kube-apiserver; `pods.mjs` does the kubelet's part, readiness probe included |
| Agent | the runtime's real entrypoints with the pinned Claude Code and Codex, and their real browser tool |
| Browser | real Chromium with the real supervisor |
| Person | the real web app in a second Chromium: enters the value, approves every tool |
| Model | `model.mjs`, a fixed list of tool calls; it keeps every request |
| Website | `https://signin.example` on this machine; after the sign-in it shows the value again as text and in the title |

1. **Claude Code**, interactive: asks for the secret, tries it on another website first (refused), signs in.
2. **Codex**, unattended: the owner allowed the website before.
3. **A routine** with Claude Code: the cluster's own controllers start the run from the CronJob the hub wrote. The
   other website is refused, nobody is asked, and no cookies are stored.
4. **Control**: the model types the value as a text, as it had to before. The same search must find it, or finding
   nothing in 1 to 3 would mean nothing.

`search.mjs` looks for the value as it is, JSON-escaped, URL-encoded, in UTF-16 and base64, and inside gzip.

```sh
REPO=<repo> RIG=<scratch dir> KUBECTL=kubectl KUBECONFIG_ADMIN=<admin kubeconfig> \
  BACKEND=<repo>/backend/bin/Debug/net10.0/AgentHub.Api.dll DOTNET=dotnet PG_DUMP=pg_dump PGDB=agenthub958 \
  S3_ENDPOINT=http://127.0.0.1:3910 S3_BUCKET=<bucket> S3_KEY=<key> S3_SECRET=<secret> \
  CHROME=<chromium> CLAUDE_BIN_DIR=<dir> CODEX_BIN_DIR=<dir> DISPLAY=:97 node proof.mjs
```

PostgreSQL is expected on 127.0.0.1:54329 with an empty database. The cluster needs the controller manager with the
CronJob and Job controllers, the namespace `agenthub-sessions` and its service account `agenthub-agent`. **Use a
cluster made for this only: the proof deletes all pods, Jobs and CronJobs in that namespace, and all secrets of the
hub's user.** `frontend` and `browser-runtime` need `npm ci`. Screenshots and logs go to `RIG/out`, never into Git.

## Result

27 of 27, with Claude Code 2.1.358, Codex 0.180.0 and Chromium 1260. The control value turned up in the model
requests, the CLI's transcript, the state archive, the uploaded transcript and the database.

## What it does not show

- The control value was not in the uploaded scrollback, the logs or the chat messages either, so "nothing" there is
  weaker evidence than elsewhere.
- Pixels: the search reads bytes. A screenshot taken while a page shows the value as text shows it to the model.
  The screenshot of the field itself is covered, as the images in the model requests show.
- Codex reads its managed hooks from `/etc/codex`, where only root can write. The rig puts the same hooks into the
  user's configuration.
- No VNC server runs, so the browser pane says "Reconnecting".
