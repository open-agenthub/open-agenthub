<div align="center">

<img src="frontend/public/favicon.svg" alt="Open AgentHub Logo" style="height: 150px"/>  
  
# Open AgentHub

**Put agents to work on your server—even when your laptop is closed.**

[![Build](https://github.com/open-agenthub/open-agenthub/actions/workflows/build-images.yml/badge.svg)](https://github.com/open-agenthub/open-agenthub/actions/workflows/build-images.yml)
[![Helm chart](https://github.com/open-agenthub/open-agenthub/actions/workflows/release-chart.yml/badge.svg)](https://github.com/open-agenthub/open-agenthub/actions/workflows/release-chart.yml)
[![Coverage](https://codecov.io/gh/open-agenthub/open-agenthub/branch/main/graph/badge.svg)](https://codecov.io/gh/open-agenthub/open-agenthub)
[![Version](https://img.shields.io/github/v/release/open-agenthub/open-agenthub?include_prereleases&label=version&color=f2a33c)](https://github.com/open-agenthub/open-agenthub/releases)
[![License](https://img.shields.io/badge/license-AGPL--3.0%20+%20commercial%20ee-blue)](LICENSE)
[![Website](https://img.shields.io/badge/website-open--agenthub.github.io-f2a33c)](https://open-agenthub.github.io)

[Website](https://open-agenthub.github.io) ·
[Quick start](#quick-start) ·
[Features](#features) ·
[How it works](#how-it-works) ·
[Security](#security) ·
[Pricing](https://open-agenthub.github.io/#pricing)

</div>

---

Open AgentHub is a self-hosted workspace for Claude Code and other supported agents.
Give one agent a task or coordinate a specialised software team. Inspect the work in
your browser and answer decisions from another device.

## What would you like to get done?

- **Keep an agent working with internal apps.** Run it on a host independent of your
  laptop, with the required network access, tools and credentials. Return to a report,
  files or a code change you can inspect.
- **Take a software task from brief to announcement.** Coordinate development,
  independent review, release work and announcement drafts, with you setting direction
  and deciding what ships. You configure the roles, tools and publishing permissions.
- **Work in websites without a custom integration.** Use the real integrated browser
  in a supported running session: open pages, read them, type and fill in forms. Take
  over for a login, or have an agent build and check a web application in the browser.

Keep your host and chosen model endpoint running. Use a provider account, or connect
Claude Code, Codex or OpenCode to a compatible model server in your own network.
AgentHub does not need a public address. Telegram polling and Slack Socket Mode
use outgoing connections; they still require access to their services. A fully
air-gapped deployment has not been tested end to end. Internal tools need a reachable
network path and the access you grant; AgentHub does not provide a built-in VPN.
The packaged Claude Code, Codex, Cursor, OpenCode and OpenClaw runtimes support the integrated browser
when it is enabled and allowed. An interactive session can receive the next task;
an autonomous session handles one task and ends. A scheduled run gets the browser
only if its owner allows it.

We use AgentHub to work on AgentHub itself, with us setting direction and reviewing
decisions. [Meet our AI leads and inspect selected outputs](https://open-agenthub.github.io/blog/meet-our-ai-leads/).
The AGPL-3.0 Community core includes agent-to-agent coordination; optional human-team
sharing and governance features use a paid commercial Enterprise licence.

[Choose a first task](https://open-agenthub.github.io/#use-cases) ·
[Visual first steps](https://open-agenthub.github.io/docs/walkthrough.html) ·
[Quick start](#quick-start)

```
 Browser/Phone ──HTTPS/WSS──► Backend (C# / ASP.NET Core)  ──K8s API──► Agent pod
   Vue 3 + xterm.js            - Auth (OIDC, any provider)              - isolated, unprivileged
                               - Session orchestration                  - git + ssh + selected CLI
                               - WS terminal proxy                      - session-agent (PTY+WS)
                                                                        - Claude Code, Codex, Cursor, OpenClaw, or OpenCode
                                                                        - selected secrets/MCP mounted
```

## Features

- **Conversation workspace alongside the terminal** — the Workspace tab combines readable
  conversation history, compact tool activity, copy/quote actions, a message composer, files,
  and an optional terminal drawer. Settings save your preferred Workspace or Terminal view
  in this browser. Claude Workspace sessions stream live; terminal sessions show
  their saved native conversation where available. Switch views without restarting the agent.
- **Interactive, autonomous, or scheduled sessions** — watch and answer live, hand off a
  prompt for unattended work, or run recurring jobs as CronJobs. A scheduled session has the
  integrated browser only if its owner allows it.
- **Claude, Codex, Cursor, OpenClaw, or OpenCode per session** — choose the agent and Subscription or API-key
  billing independently in every mode. OpenCode runs on an OpenCode Go subscription (or Zen) through
  one API key from the opencode.ai console. Cursor, OpenClaw, and OpenCode are peer agents with the same session
  modes; they do not use Claude's legacy `Auto` authentication. Migrated Claude sessions
  may retain internal legacy `Auto` until explicitly changed; new sessions cannot select it.
- **Supervise from anywhere** — mobile-first web UI with live terminal streaming
  (xterm.js); reconnect from your phone and the scrollback replays.
- **Bring your own container image** — run the agent inside your project's toolchain
  image; the selected Claude, Codex, Cursor, OpenClaw, or OpenCode runtime, Node, and terminal transport are
  copied in automatically.
- **Opt-in root mode** to install tools inside the container (apt, npm -g, …) while the
  pod stays unprivileged.
- **Bring your tools via MCP** — attach any MCP server (issue tracker, database,
  observability) per session and turn the agent into a teammate.
- **Remote MCP session orchestration** — external AIs (Cursor, Claude Desktop, …) create,
  list, wait on, and delete sessions via the built-in HTTP `/mcp` endpoint with browser
  login (opt in with `mcp.enabled`), or the `mcp/agenthub` stdio server with a personal API token; when enabled, in-session agents also get the built-in `agenthub_sessions` MCP.
- **Versioned skill library with a built-in MCP server** — save reusable skills
  (SKILL.md plus helper scripts and other files) personally or per project; every
  save keeps the previous versions restorable. Sessions materialize the matching
  skills into the agent's own skill directory and keep it in sync while they run, so a skill
  another session just saved is listed to the agent within a minute — live for Claude Code,
  Codex and OpenCode, at the next start for OpenClaw ([docs/skill-library-sync.md](docs/skill-library-sync.md)).
  The agent itself can also search (full-text, optionally
  semantic via a configurable embeddings endpoint), read, upload, and roll back
  skills through the injected `skill-library` MCP server. Helper scripts move by path,
  not by value: `upload_skill` reads a directory, a file or a `.tar.gz` off the session's
  disk and `get_skill` writes a skill back to an `out_dir`, so a large script costs the
  agent no context in either direction. Skills the agent creates locally under
  `~/.claude/skills` are picked up and imported into the library automatically, and an
  end-of-turn hook asks the agent whether what it just worked out belongs in the library —
  so agents grow a shared, versioned knowledge base as they work.
- **Visible browser on demand** — the built-in `agenthub_browser` MCP starts one isolated
  Chromium only when the agent needs it. The same desktop appears beside the chat through
  noVNC, while idle sessions consume no browser CPU or memory. Copy and paste work between
  your own machine and the remote page: Ctrl/Cmd+C, X and V over the browser pane carry
  plain text both ways for anyone allowed to control it
  ([`docs/browser-security.md`](docs/browser-security.md#clipboard)). A scheduled session gets a
  fresh, signed-out browser in every run if its owner allows it
  ([`docs/scheduled-browser.md`](docs/scheduled-browser.md)).
- **Community Edition projects and session duplication** — organize sessions into personal projects and duplicate reusable settings into an independent session without copying conversation state or credentials.
- **Sessions that delete themselves** — set a deadline per session (hours or days, counted
  from its start or from the last time anyone used it) in the web app, the remote API or the
  MCP tools; the remaining time is shown everywhere the session is listed. See
  `docs/session-expiry.md`.
- **Subscription login that sticks** — sign in inside the selected provider container;
  refreshed Claude, Codex, Cursor, OpenClaw, or OpenCode file-based authentication is persisted per user in the
  background. Codex uses its device-code flow in headless sessions; Cursor uses
  `agent login` with a file-backed credential store; OpenClaw uses interactive auth under
  `~/.openclaw`; OpenCode uses `opencode auth login`. Host authentication files are never
  copied into the cluster by the setup scripts.
- **Usage & cost dashboard** — token/cost telemetry per session, split into real
  **API cost** and the estimated **“would have cost”** of subscription-covered sessions;
  plus pod resource consumption (CPU time, peak memory, network traffic) reported by
  every session. Set yourself a monthly API budget (admins can enforce org-wide limits
  in the Enterprise Edition).
- **Push notifications** when your agent has a question (via webhook, e.g. n8n → Slack).
- **Chat integrations** — session updates, replies, permission approvals, and starting
  new sessions (`/new <prompt>`) from your phone via **Telegram or Signal** (free,
  community) — Slack is part of the Enterprise edition — plus browser desktop
  notifications. Claude, Codex, Cursor and OpenCode sessions take part; OpenClaw has no
  hook for it. [Setup and per-runtime details below.](#chat-integrations)
- **Auto approve** — let a session run its tools without asking, set when you create the
  session or flipped on a running one. [Details below.](#auto-approve)
- **OIDC login** with any compatible provider, Authorization Code Flow + PKCE.
- **Account deletion (GDPR)** — every user can irreversibly delete their account under
  **Settings → Profile**: all sessions, files, credentials, git connections, skills,
  MCP servers, usage history and chat links are purged from the database, Kubernetes
  secrets and object storage. (The identity at the OIDC provider itself is not touched.)
- **Security by default** — unprivileged pods, default-deny network policies, per-user
  secrets, no Kubernetes service-account token in agent pods, and only the selected
  provider credential mounted or injected. [Details below.](#security)

## Quick start

### Option A — you have a Kubernetes cluster

Prebuilt images come from `ghcr.io/open-agenthub/open-agenthub/*`; the chart from our
Helm repository:

```bash
helm repo add agenthub https://open-agenthub.github.io/open-agenthub
helm install agenthub agenthub/open-agenthub -n agenthub --create-namespace \
  --set postgres.password=$(openssl rand -hex 16) \
  --set ingress.host=hub.your-org.example
```

Keep the generated Postgres password: on a later `helm upgrade` pass `--reset-then-reuse-values` (or
the same password) — Postgres keeps the password it was initialised with.

> **Object storage is strongly recommended.** Without it the hub runs, but sessions cannot
> be resumed in a fresh pod, finished sessions keep no history, and uploaded session files
> and artifacts disappear with the agent pod. Either point `s3.*` at a provider you already
> run, or let the chart deploy Garage — see [object storage](#object-storage) below. The
> quickstart scripts of Option B set this up automatically.

### Option B — you don't have Kubernetes

The all-in-one quickstart sets up a single-node cluster and deploys Open AgentHub with
persistent Postgres **and** object storage (recommended: 4 vCPU / 6 GB RAM — good for up
to ~6 users):

| Platform | Command | Cluster |
|---|---|---|
| Linux | `curl -fsSL https://open-agenthub.github.io/install.sh \| sh` | installs k3s |
| macOS | `curl -fsSL https://open-agenthub.github.io/install.sh \| sh` | k3d in Docker Desktop |
| Windows | `iwr -useb https://open-agenthub.github.io/install.ps1 \| iex` | k3d in Docker Desktop |

The scripts are safe to re-run (generated passwords and storage keys are kept) and never
deploy into whatever cluster your current kubectl context points at. To deploy into an
existing cluster instead, set `AGENTHUB_KUBE_CONTEXT=<context>` (Linux/macOS). Object
storage can be skipped with `AGENTHUB_OBJECT_STORAGE=0` — not recommended.

### First steps after installation

1. **Open the UI.** With an ingress: `https://<your-host>`. Without one (the quickstart
   default): `kubectl -n agenthub port-forward svc/agenthub-frontend 8080:80` →
   http://localhost:8080 (the quickstart prints the command with the right `--context`).
   The frontend proxies `/api` and `/ws` to the backend, so one port-forward is enough.
2. **Sign in with the API key.** Without OIDC the chart generates a random API key into the
   Secret `agenthub-api-key`; the UI asks for it once per browser session and it acts as the
   admin user `admin`. `helm status agenthub -n agenthub` prints how to read it:
   ```bash
   kubectl -n agenthub get secret agenthub-api-key -o jsonpath='{.data.api-key}' | base64 -d; echo
   ```
   The backend refuses to start with no login configured at all; `auth.insecureDevMode=true`
   turns the login off for local development only ([docs/no-oidc-api-key.md](docs/no-oidc-api-key.md)).
3. **For more than one person, enable OIDC.** See the
   [provider examples below](#configuring-oauthoidc-login), then:
   ```bash
   helm upgrade agenthub agenthub/open-agenthub -n agenthub --reset-then-reuse-values \
     --set oidc.authority=<issuer-url> \
     --set oidc.clientId=<client-id> \
     --set oidc.audience=<expected-audience> \
     --set-string ee.admins=<your-username>
   ```
   With OIDC nobody is an administrator until one is named in `ee.admins` (the
   `preferred_username`); more can be made admins in the admin area later
   ([docs/admin-bootstrap.md](docs/admin-bootstrap.md)). Data created with the API key stays with
   its owner (default `admin`) and becomes visible to the identity-provider user with that
   username; choose a unique `auth.apiKey.owner`, or move or delete that data, before switching.
4. **Store your credentials** (Settings → Credentials): SSH key or GitLab/GitHub token
   for repo access, plus an Anthropic, OpenAI, Cursor, or OpenCode API key if using API-key billing.
   OpenClaw ApiKey mode reuses those existing keys (pick Anthropic, OpenAI, or Cursor as the
   source). These inputs are write-only; status responses expose only stored/not-stored booleans.
5. **Start your first session**: pick Claude, Codex, Cursor, OpenClaw, or OpenCode, Subscription or API key,
   and a mode (interactive / autonomous / scheduled), plus any repo, custom image,
   policy, and MCP config. An Interactive Subscription session can complete provider
   login in its terminal; Codex uses `codex login --device-auth`, Cursor uses
   `agent login`, OpenClaw uses `openclaw models auth add`, and OpenCode uses
   `opencode auth login` (choose OpenCode Go and paste the console key).

6. **Connect an external MCP client (optional).** Prefer the HTTP endpoint over cloning a
   local stdio server: configure HTTPS and opt in with `mcp.enabled: true`, then copy setup
   from **Settings → Connect to AgentHub**. With OIDC, allow the
   `<public_url>/connect/oidc-callback` redirect. The endpoint stays off by default; see
   [the safety decision](docs/mcp-server.md#default-off-decision). A local stdio server
   with a personal API token remains available when HTTP is unsuitable.

All configuration values (host, TLS issuer, images, S3, OIDC, resource limits) live in
[`helm/open-agenthub/values.yaml`](helm/open-agenthub/values.yaml).

### Object storage

S3-compatible object storage is **recommended for every installation**: it enables session
resume, history of finished sessions, persistent session files and artifact uploads. The
quickstart scripts (Option B) deploy and bootstrap it automatically.

Point `s3.*` at a provider you already run, or let the chart deploy one: with
`objectStorage.enabled=true` it brings up a single-node [Garage](https://garagehq.deuxfleurs.fr/)
(with PVCs) and wires `s3.serviceUrl`, `s3.accessKey` and `s3.secretKey` to it. Garage creates
neither a layout nor a bucket nor a key by itself, so that one-time bootstrap is a step of its
own:

```bash
AK=GK$(openssl rand -hex 12); SK=$(openssl rand -hex 32)   # keep these for later upgrades
helm upgrade agenthub agenthub/open-agenthub -n agenthub --reset-then-reuse-values \
  --set objectStorage.enabled=true \
  --set-string objectStorage.accessKey=$AK,objectStorage.secretKey=$SK \
  --set-string objectStorage.rpcSecret=$(openssl rand -hex 32),objectStorage.adminToken=$(openssl rand -hex 16)
kubectl -n agenthub rollout status statefulset/garage
garage() { kubectl -n agenthub exec garage-0 -- /garage "$@"; }
garage layout assign -z dc1 -c 18GB "$(garage node id -q | cut -d@ -f1)"
garage layout apply --version 1
garage bucket create agenthub
garage key import --yes "$AK" "$SK" -n agenthub-key
garage bucket allow --read --write --owner agenthub --key agenthub-key
kubectl -n agenthub rollout restart deployment/agenthub-backend
```

`setup-dev.sh` / `setup-dev.ps1` do the same for development (`--with-object-storage`,
`-WithObjectStorage`), generate the credentials, and skip whatever is already in place on a
redeploy.

### Database connections

Each backend replica shares one Postgres pool across all of its stores, plus a small second
pool for held advisory locks. A replica holds about 3 connections after startup and about 20
under load. The ceiling is `backend.database.maxPoolSize + backend.database.lockPoolSize + 4`,
which is 32 with the defaults (20 and 8). Size the database's `max_connections` for
`backend.replicas` times that, plus one surge pod during a rolling update and any other clients:
96 for the default two replicas during an update. Browser locks share one dedicated connection
per replica. Include reserved connections when sizing the database.
[docs/postgres-connections.md](docs/postgres-connections.md) has the measurements.

### Configuring OAuth/OIDC login

Open AgentHub speaks standard OIDC: the frontend runs the Authorization Code Flow with
PKCE (public client, no secret), the backend validates the JWT access token against
`oidc.authority` / `oidc.audience`. The user's `preferred_username` claim is the tenant
key. Register the following in your provider:

- **Redirect URI:** `https://<host>/auth/callback`
- **Post-logout redirect URI:** `https://<host>`
- **Allowed web origins / CORS:** `https://<host>`

Register a public OIDC client with Authorization Code Flow and PKCE method `S256`.
Configure the provider to issue JWT access tokens for this application's audience and to
include a stable `preferred_username` claim. Add `email` and `email_verified` to the access token
if people should be found by address or use Slack, and require confirmed addresses where people can
register or change them themselves ([docs/confirmed-addresses.md](docs/confirmed-addresses.md)). If it requires a dedicated API scope, add
that scope to `oidc.scope` alongside `openid profile email`. The browser also always requests
`offline_access` to renew sessions after idle periods; allow it and issue refresh tokens for
this public client. Providers must return JWT access tokens, publish discovery and signing keys,
and allow browser requests to their token endpoint. Support depends on these capabilities;
providers that return opaque access tokens need a compatible identity broker.

```bash
helm upgrade agenthub agenthub/open-agenthub -n agenthub --reset-then-reuse-values \
  --set oidc.authority=https://identity.example.com \
  --set oidc.clientId=agenthub \
  --set oidc.audience=agenthub \
  --set-string ee.admins=<your-username>
```

Before switching a quickstart to team login:

1. Give the instance a stable hostname, for example `hub.example.com`, with DNS pointing at
   your ingress and a trusted TLS certificate. Set `ingress.enabled=true`, `ingress.host`,
   `ingress.tlsSecretName` to your certificate Secret. Update
   `frontendOrigin` to `https://hub.example.com`. Keep the existing release name and namespace.
2. Register the HTTPS redirects and origin above at the issuer. Both the browser and backend
   must reach the issuer hostname and trust its TLS certificate; cluster-only DNS is insufficient.
3. Save these settings with the OIDC values in your values file, then run `helm upgrade agenthub
   agenthub/open-agenthub -n agenthub --reset-then-reuse-values -f team-values.yaml --wait --timeout 5m`.
   OIDC takes precedence over the quickstart API key. Sign in as a configured administrator
   (`ee.admins`) before sharing the URL with your team. Existing API-key-owned sessions keep
   their original owner; changing login does not migrate ownership.

`oidc.requireHttpsMetadata` defaults to `true`. Keep it enabled for team deployments.
For an isolated HTTP issuer in a local test only, set it to `false`; this changes backend
metadata retrieval, not browser mixed-content restrictions or TLS trust. The backend validates
issuer metadata and signing keys before serving traffic. If it cannot fetch them within 20
seconds, it exits with one startup error. Check `kubectl logs -n agenthub deployment/agenthub-backend`
for DNS, TLS and issuer configuration; correct the values and retry the upgrade.

If an interrupted upgrade leaves the release in `pending-upgrade`, stop the original upgrade
process first. Run `helm history agenthub -n agenthub`, identify the previous successful
revision, then `helm rollback agenthub <revision> -n agenthub --wait --timeout 5m`. Correct the
OIDC values before upgrading again. Do not delete release Secrets to bypass the lock.

Opaque access tokens are not supported. An identity broker can supply compatible JWT
access tokens when an upstream provider cannot. An ID token alone does not satisfy the
backend's access-token validation.

<details>
<summary><b>Build your own images / deploy without Helm</b></summary>

```bash
# Build & push images (e.g. from a fork)
REG=registry.example.com/agenthub TAG=0.1.0
docker build -f backend/Dockerfile -t $REG/backend:$TAG .
docker build -t $REG/frontend:$TAG ./frontend
docker build -f agent-runtime/claude/Dockerfile -t $REG/agent-runtime-claude:$TAG ./agent-runtime
docker build -f agent-runtime/codex/Dockerfile -t $REG/agent-runtime-codex:$TAG ./agent-runtime
docker build -f agent-runtime/cursor/Dockerfile -t $REG/agent-runtime-cursor:$TAG ./agent-runtime
docker build -f agent-runtime/openclaw/Dockerfile -t $REG/agent-runtime-openclaw:$TAG ./agent-runtime
docker build -f agent-runtime/opencode/Dockerfile -t $REG/agent-runtime-opencode:$TAG ./agent-runtime
docker build -t $REG/browser:$TAG -f browser-runtime/Dockerfile .
docker push $REG/backend:$TAG && docker push $REG/frontend:$TAG
docker push $REG/agent-runtime-claude:$TAG && docker push $REG/agent-runtime-codex:$TAG
docker push $REG/agent-runtime-cursor:$TAG && docker push $REG/agent-runtime-openclaw:$TAG && docker push $REG/agent-runtime-opencode:$TAG
docker push $REG/browser:$TAG

# image.registry/image.tag select all seven defaults; without image.tag the chart's
# appVersion is used, so a chart version installs exactly that release. Full runtime overrides are
# agent.images.claude, agent.images.codex, agent.images.cursor, agent.images.openclaw, and agent.images.opencode. Browser uses its
# explicit repository override. For a private registry, create the pull secret in BOTH
# namespaces and set image.pullSecret.
helm upgrade --install agenthub helm/open-agenthub -n agenthub --create-namespace \
  --set image.registry=$REG --set image.tag=$TAG \
  --set browser.image.repository=$REG/browser --set browser.image.tag=$TAG \
  --set postgres.password=<pw>
```

Plain manifests without Helm are available under [`k8s/`](k8s/) (namespaces, RBAC,
backend, network policies, dev Postgres) — fill in the secrets before applying.

</details>

### Auto approve

Normally every tool a session wants to use raises a permission prompt — in the web app
and, if configured, in your messenger. **Auto approve** answers those prompts with "allow"
automatically, so the agent works without interruption.

It can be set two ways:

- **When creating a session** — the *Auto approve* checkbox in the new-session dialog.
- **From a permission prompt** — the *Allow everything* button, next to *Allow* and
  *Allow (don't ask again)*.
- **On a running session** — the *Auto approve* toggle in *Edit session*.

The last two apply immediately, no restart: the backend evaluates the flag per permission
request. Switching it on also approves the prompts that are already waiting. While it is
on, a banner above the terminal offers *Turn off*.

Recommended only for **non-root containers**. With *Run as root* the agent may run any
command as root in that container, unattended — combine the two only for a container you
would hand over anyway. Auto approve changes nothing about the pod's isolation: network
policies, the unprivileged pod spec, and the per-user secret mounts all still apply, so
the blast radius stays the session's own container.

What it does *not* change: the session's own container is still the boundary. Auto approve
grants nothing outside it.

### Chat integrations

Telegram and Signal are **community features** (free, no license); Slack is part of the
[Enterprise edition](ee/README.md). All of them notify you when a session waits for input
or finishes, and let you reply and approve permission prompts from your phone. Long
answers are split across several messages; permission prompts expire after ~30 minutes
(answer in the web terminal then). Telegram and Signal require a **single backend
replica** (`backend.replicas=1`) — Telegram `getUpdates` and the Signal receive socket
allow only one consumer, and the chart refuses to render otherwise.

What reaches the chat depends on the runtime, because the thread is opened by a hook inside
the session and only **interactive** sessions wait for anyone:

| Runtime | Waiting for input | Finished / failed | Replies from chat | Permission prompts |
|---|---|---|---|---|
| Claude | yes, with the agent's last message | yes | yes | yes |
| Codex | yes, at the end of every turn, with the agent's last message | yes | yes | yes |
| Cursor | yes, at the end of every turn (generic text — the CLI's stop hook carries no message) | yes | yes | no — Cursor decides approvals from its own allowlist, there is no hook to relay them |
| OpenClaw | **no** — OpenClaw has no per-turn hook, so no thread is ever opened | no | no | no |
| OpenCode | yes, at the end of every turn, with the agent's last message | yes | yes | yes — the policy plugin asks the hub like the Codex hook |

Autonomous and scheduled sessions never open a thread themselves: nobody is asked anything,
and "finished"/"failed" is posted only where a thread already exists. Details and what was
verified against the pinned CLIs: [`docs/chat-relay.md`](docs/chat-relay.md).

<details>
<summary><b>Telegram</b></summary>

1. Create a bot via [@BotFather](https://t.me/BotFather) and copy the token.
2. Enable it:
   ```bash
   helm upgrade agenthub agenthub/open-agenthub -n agenthub --reset-then-reuse-values \
     --set chat.telegram.enabled=true --set chat.telegram.botToken=<token> \
     --set backend.replicas=1
   ```
   (Without Helm: env vars `Chat__Telegram__Enabled=true`, `Chat__Telegram__BotToken`.)
3. Each user links their account under **Settings → Notifications → Telegram**:
   **Generate link code**, then open the t.me deep link — or send `/link <code>` to the
   bot directly.

**Per-session forum topics** (optional): create a Telegram group, enable **Topics**, add
the bot as admin with the **Manage topics** permission, and send `/link <code>` in the
group — every session then gets its own topic. Note: **everyone in a linked group** can
reply to sessions and approve permission prompts.

Commands: `/new [+repo …] <prompt>` (start an autonomous session right from the chat —
leading `+name`, `+group/name`, `+name#branch` or `+https://…` tokens attach repositories),
`/repos [query]` (list your GitHub/GitLab projects), `/sessions` (list), `/use #ab12` (or `/use ab12`)
(route plain replies), `/unpin` (or `/use auto`), `!status`. Plain messages are typed into the active session's
terminal. Until you pick one with `/use`, the active session is whichever session posted last;
after `/use` it stays the one you picked, whatever other sessions post, until you `/use`
another or `/unpin`. A message in a session's own forum topic always goes to that session. Only **one backend replica** may run Telegram long-polling (a second poller
conflicts on `getUpdates`).
</details>

<details>
<summary><b>Signal</b></summary>

1. Enable it — this deploys
   [signal-cli-rest-api](https://github.com/bbernhard/signal-cli-rest-api) with a
   persistent volume for the account keys:
   ```bash
   helm upgrade agenthub agenthub/open-agenthub -n agenthub --reset-then-reuse-values \
     --set chat.signal.enabled=true --set-string chat.signal.number=+15551234567 \
     --set backend.replicas=1
   ```
2. Register the sender number once via port-forward: `POST /v1/register/<number>` +
   `/v1/register/<number>/verify/<token>` (SMS/voice code), or link it as a secondary
   device via QR code — the exact commands are in the comment block of
   [`helm/open-agenthub/templates/signal-cli.yaml`](helm/open-agenthub/templates/signal-cli.yaml).
3. Each user enters their number under **Settings → Notifications → Signal** and confirms
   the 6-digit verification code sent via Signal.

Reply routing: **quote** a session message to answer that session; plain replies go to
the newest session, or, once you picked one with `!use`, to that one until `!unpin` (or
`!use auto`); other sessions' messages do not change it. React 👍/👎 on a permission prompt to
allow/deny; quote-reply `always` for allow-always. Commands: `!new [+repo …] <prompt>`
(start an autonomous session — leading `+name` tokens attach repositories),
`!repos [query]` (list your GitHub/GitLab projects), `!sessions`, `!use #ab12` (or `!use ab12`), `!unpin`, `!status`.
</details>

**Desktop notifications** (browser): a notification when a session waits for input or
finishes — enable per device under **Settings → Notifications**.

### Docker Desktop Kubernetes development

For a local Kubernetes environment, the setup scripts build backend, frontend, Claude
runtime, Codex runtime, Cursor runtime, OpenClaw runtime, OpenCode runtime, and browser images locally, deploy the
agenthub-dev Helm release into the agenthub-dev control namespace, and use
agenthub-dev-sessions for session pods. They refuse to run unless the active kubectl
context is docker-desktop.

On Windows PowerShell:

~~~
.\setup-dev.ps1
~~~

Use .\setup-dev.ps1 -NoPortForward when you want the checks and deployment without a
foreground port-forward. On Bash-compatible shells:

~~~
./setup-dev.sh
~~~

Use ./setup-dev.sh --no-port-forward for the same non-blocking behavior. The default
command checks the backend and frontend, then serves the UI at
http://localhost:8080 until you stop the port-forward. PostgreSQL uses ephemeral storage
and a generated password for this development release.

The development profile enables header-based test identities so local integration tests can
exercise owner, viewer, and collaborator behavior without an external identity provider.
This authentication is local-only, guarded by the Development environment, and must not
be enabled for a production deployment. The profile is defined in
helm/open-agenthub/values-dev.yaml.

To inspect or remove the release:

~~~
kubectl -n agenthub-dev get pods
helm uninstall agenthub-dev -n agenthub-dev
kubectl delete namespace agenthub-dev-sessions
~~~
### Local development

Backend: `cd backend && dotnet run` (uses `~/.kube/config`). Frontend:
`cd frontend && npm install && npm run dev` (Vite proxies `/api` and `/ws` to
`localhost:8080`). Leave `Oidc:Authority` empty to run without auth — every request acts
as user `dev`.

## Components

| Path | Contents |
|------|----------|
| `backend/` | ASP.NET Core: REST + WS proxy, K8s orchestration, JWT auth |
| `agent-runtime/` | Separate Claude, Codex, Cursor, OpenClaw, and OpenCode images sharing provider-neutral PTY/WS transport |
| `browser-runtime/` | Hardened Chromium, Xvfb, VNC, websockify, and cookie checkpoint supervisor |
| `frontend/` | Vue 3 + Vite + xterm.js, mobile-first |
| `helm/open-agenthub/` | Helm chart (recommended deployment) |
| `k8s/` | Plain manifests (namespaces, RBAC, backend, NetworkPolicies) |
| `ee/` | Enterprise features (commercial license, see below) |

## How it works

1. **Credentials** (SSH key, Git token, provider API keys, and provider subscription
   files) are stored per user in general and provider-specific Kubernetes Secrets. API fields are
   write-only and credential values cannot be read back through the public API.
   Named **session secrets** are stored the same way and reach a session as environment variables
   or files in `~/.secrets`, selected per project and narrowed per session; their values are
   masked in uploaded scrollback, transcripts and chat relays ([docs/session-secrets.md](docs/session-secrets.md)).
2. **Start a session**: pick agent, billing source, and mode. A repo may be cloned into
   `/workspace/repo`; optional MCP and structured policy configuration follows the
   selected provider. A custom glibc image can receive the selected provider runtime by
   init-container injection; bash, git, and curl are required.
3. The backend creates a **pod** (interactive/autonomous) or a **CronJob** (scheduled).
4. The shared transport runs `claude`, `codex`, Cursor's `agent`, or `openclaw` under a **PTY** and
   serves a WebSocket with **scrollback** — reconnecting from your phone replays the history.
5. The built-in browser MCP is registered automatically. Its first `browser_start` creates
   one browser pod for that live session; no browser resources exist before the request.
6. The agent controls Chromium over session-scoped CDP. The authenticated **WS proxy**
   forwards the same noVNC desktop to the UI, where it appears left of the agent terminal.
   The UI intentionally has no manual browser start or stop controls.

### Remote MCP session orchestration

Prefer the built-in **HTTP endpoint**: enable Helm `mcp.enabled: true`, set the public
HTTPS origin (`mcp.publicUrl`, or derived from `ingress.host`), and open **Settings →
Connect to AgentHub** for ready-to-paste Claude Code, Claude Desktop and Cursor setup.
Clients register automatically and open a browser for instance login and consent. For OIDC,
allow `<public_url>/connect/oidc-callback` at the identity provider. See
[Remote MCP server](docs/mcp-server.md) for prerequisites and the default-off decision.

For clients that need a local process, the secondary option is the stdio MCP under
`mcp/agenthub/`, authenticated with a personal API token from **Settings → API tokens**.
Configure `AGENTHUB_URL` (your hub origin) and `AGENTHUB_TOKEN`, and run
`node <path-to-repo>/mcp/agenthub/server.mjs`. The API tokens page includes its JSON snippet.

When `spawnMcpEnabled` is true (Helm / `AgentHub:SpawnMcpEnabled`, default on), live agent
pods also receive the runtime-owned `agenthub_sessions` MCP so an in-session agent can spawn
and manage descendant sessions without mounting personal API tokens.

Sessions of one project form a fleet: `agents_list`, `agent_send` and `agent_inbox` let them
find and message each other. A message sent with `priority` is pushed into the running agent
instead of waiting for its inbox poll, and `interrupt` stops its current work first; the
session view has a "✉ Messages" panel that does the same for the owner and lists what arrived,
with a badge for the count, so incoming messages never cover the terminal. How a push reaches
the agent depends on the runtime ([`docs/priority-messages.md`](docs/priority-messages.md)):

| Runtime | Priority delivery |
|---|---|
| Claude | the `agenthub-fleet` mod inside Claude Code adds it to the running turn, which reads it with its next model request, or submits it as the next prompt when the agent is idle (also in chat UI and `-p` runs); a chat-UI session without the mod gets it over the stream-json pipe |
| Codex, Cursor, OpenClaw | typed into the interactive terminal as a queued prompt; autonomous runs: inbox only |

What could not be pushed stays in the inbox, and the sender is told (`deliveredVia: inbox`).

When a stored login hits its usage limit, the hub marks the account until the window resets,
moves a running session to another available account of the same provider (per session:
`accountFailover: auto|off`), and tells the session and the notifiers. New sessions avoid an
exhausted account. How the hub finds out depends on the runtime
([`docs/account-limits.md`](docs/account-limits.md)):

| Runtime | Limit detection |
|---|---|
| Claude | the `agenthub-fleet` mod reads the rate-limit windows Claude Code reports and posts a window at 100 % (`AGENTHUB_LIMIT_THRESHOLD`) |
| Codex, OpenClaw | the session agent matches the CLI's own usage-limit notice in its output (strings verified against the pinned versions) |
| OpenCode | the same, for OpenCode's Go and free-tier notices; `opencode run` waits silently at a limit, so the policy plugin prints the notice in unattended sessions |
| Cursor | output patterns, conservative and unverified — the CLI prints the API's text verbatim |

`account_status` and `account_switch` (every MCP server) and `PATCH /api/remote/sessions/{id}/credential`
do the same by hand; a session may switch itself.

An agent that needs a secret calls `secret_request` (in-session `agenthub_sessions` server) rather than
asking in the conversation: the owner gets a question with a link to the pre-filled form, enters the
value in the web app, and the tool learns only that the secret is there and under which name
(`docs/session-secrets.md`). `secrets_list` names what the session has.

An agent that needs a person to decide calls `decision_request` with a question, options, context,
urgency and an optional deadline. An answer in the person's own words is accepted beside the options
unless the agent sets `allowText: false`. The owner or a collaborator of the session answers;
the tool returns the answer with who gave it, and a request nobody answered in time stays open for
`decision_wait` (`docs/decision-requests.md`). `GET /api/decisions` lists the open requests,
`POST /api/decisions/{id}/answer` answers one, `GET /api/sessions/{id}/decisions` is the audit.

## Agents, authentication, and policy

Agent and billing choices are independent for Interactive, Autonomous, and Scheduled
sessions. Subscription mode mounts only the selected provider's writable authentication
file; a background watcher persists valid login and refresh updates to that user's
provider-specific Secret. Claude login happens through its normal in-container flow;
Codex uses device-code authentication; Cursor uses `agent login` with
`AGENT_CLI_CREDENTIAL_STORE=file`; OpenClaw uses interactive auth under `~/.openclaw`;
OpenCode uses `opencode auth login`, whose `auth.json` the watcher stores.
Open AgentHub does not copy a workstation's real Claude, Codex, Cursor, OpenClaw, or OpenCode
authentication files into the cluster.

API-key mode never mounts the subscription Secret. For provider authentication, Claude
scopes `ANTHROPIC_API_KEY` to the Claude process and its descendants. Codex
Autonomous/Scheduled runs scope `CODEX_API_KEY` to `codex exec` and its descendants, while
Interactive Codex creates an ephemeral file login from the key. Cursor scopes
`CURSOR_API_KEY` to the Cursor agent process and its descendants. OpenClaw ApiKey mode
injects only the selected existing key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or
`CURSOR_API_KEY`). OpenCode scopes `OPENCODE_API_KEY` to the OpenCode process and its
descendants. The shared `/shell`
receives neither provider API key. This selected-only behavior makes the billing source
deterministic. Subscription avoids API-key billing, but it does not isolate credentials
from the running agent.
Autonomous and Scheduled sessions preflight the selected credential and fail before the
provider CLI starts when it is unavailable, with a non-secret diagnostic.


Automation policies default to deny and separately match built-in tools, MCP tool names,
and shell commands. Claude enforces exact structured shell commands through its native
allowed-tools mechanism plus AgentHub hooks; Codex matches normalized command prefixes with
a managed runtime-owned hook and workspace-write sandbox configuration; Cursor maps
structured policy into `~/.cursor/cli-config.json` permission allowlists for Autonomous and
Scheduled runs. Interactive sessions retain their normal provider approval flow and the
existing out-of-band approval path. Provider allowlists and hooks are guardrails, not a
complete container sandbox or a secret-isolation boundary; pod, namespace, RBAC, and
NetworkPolicy isolation remain mandatory.

## Security

- **No root by default**: `runAsNonRoot`, UID 1000, `allowPrivilegeEscalation: false`,
  `readOnlyRootFilesystem`, `capabilities.drop: [ALL]`, `seccompProfile: RuntimeDefault`.
  **Root sessions are opt-in** (per session; disable via `agent.allowRootSessions=false`):
  UID 0 with a writable rootfs and default capabilities, but still no `privileged`, no
  `hostPath`, no privilege escalation; namespace PSA is then `baseline` instead of `restricted`.
- **Tenant isolation** via `owner` label; users only see/delete their own sessions.
- **Least-privilege RBAC**: the backend may only manage exactly the required objects in the
  session namespace; agent pods get **no** API token (`automountServiceAccountToken: false`).
- **NetworkPolicies**: default-deny; agent egress limited to DNS/HTTP(S)/SSH.
- **Per-session browser boundary**: lifecycle calls require the callback token and the
  source IP of the exact Running session pod. Dynamic NetworkPolicies bind CDP to that
  exact pod IP; browser VNC is reachable only through the backend proxy.
- **Dedicated PSA namespace** for sessions.
- Optionally harden further: set `RuntimeClassName` to gVisor/Kata (in `appsettings`/ConfigMap).
- **Kubernetes Secrets are not encryption by themselves**: their data is base64-encoded.
  Production clusters should enable API-server encryption at rest, preferably with KMS,
  restrict backend RBAC and namespace/network access, and rotate credentials regularly.

### Trusted-code credential boundary

Provider credentials and authentication files are accessible to code and tools running
as the same agent user. Claude, Codex, Cursor, OpenClaw, and OpenCode provider-process descendants may inherit
the selected `ANTHROPIC_API_KEY`, `CODEX_API_KEY`, `CURSOR_API_KEY`, or `OPENAI_API_KEY`, and subscription
sessions can read their selected provider auth file. Run only trusted repositories and
prompts when credentials are present. Use pod and network isolation to limit exposure and
blast radius. Writable collaborators can direct the selected session's capabilities and
are part of the same trust boundary.

Selected-only mounting reduces unnecessary exposure; it does not make provider
credentials secret from the selected agent or its tools. Root sessions expand the same
risk further. Policy hooks can reject unmatched actions but cannot provide credential
isolation. Subscription authentication changes the billing source, not this limitation.

## Persistence, resume & notifications

Agent session pods use no PVCs (only the bundled Postgres and the optional Garage do).
Results flow back via `git push` or as artifacts to S3. What is persisted:

- **Postgres** = registry/status (source of truth for the session list), including the
  selected agent, authentication mode, agent conversation identifier, status, policy,
  and callback metadata.
- **Object storage** = provider-separated state (`claude-state.tgz`, `codex-state.tgz`,
  `cursor-state.tgz`, or `openclaw-state.tgz`), `scrollback.log`, `transcript.jsonl` (the
  provider's own conversation file, where the runtime has one — see `docs/transcripts.md`),
  `browser-cookies.json`, and
  `artifacts/...`. State archives exclude provider authentication files; authentication restore
  happens after state restore so stale state cannot replace the current per-user login.
  Layout: `sessions/{owner-hash}/{sessionId}/...`
- Browser persistence contains cookies only, not history, downloads, local storage, or a
  full profile. Treat the object as a credential: enable S3 encryption at rest and strict
  bucket access. It is removed when the session is deleted and is not copied on duplicate.
- **No S3 credentials inside the pod**: the backend mints **presigned URLs** (PUT/GET,
  12 h TTL) and injects them as env vars. The agent uploads/downloads via `curl`. For
  arbitrary artifacts the agent calls `POST /internal/sessions/{id}/artifact-url?name=...`
  (token-authenticated). Without S3 configured, sessions still run — resume and history
  are simply disabled.

### Session files and visual previews

The Workspace composer accepts images and documents by file picker, paste, and drag-and-drop, and
an image pasted into the agent terminal is attached too: the file is uploaded to the session and
its path pasted into the CLI, which Claude Code, Codex, OpenCode and OpenClaw turn into an image of
their own (Cursor's TUI does the same, not verified end to end). In the shell, Ctrl+V pastes text
only ([`docs/terminal-clipboard.md`](docs/terminal-clipboard.md)).
Images, PDF, Markdown, plain text and video (MP4 with H.264/AAC, WebM) can be opened in Files
beside Workspace or Terminal; a video plays in the browser's own player and can be seeked.
SVG previews use an image element; arbitrary other file types upload and download without a preview.
See [file type safety](docs/file-type-safety.md) for the serving boundary and size limits. A managed `files` MCP gives every supported agent the same
provider-neutral tools: `list_display_capabilities`, `list_files`, `read_file`,
`upload_file`, `present_file`, and `dismiss_presentation`.

Sessions of the same project can read each other's files: `list_project_files` shows what the
other sessions of the project have made, and `fetch_project_file` copies one into the calling
session's workspace. Read-only, same owner and same project only, and not for a session that is
shared with someone — see [`docs/project-files.md`](docs/project-files.md).

With S3 configured, session files are persistent. Without S3, their content lives only in
the running agent pod and expires when that pod is gone; the capabilities endpoint reports
the active storage mode and every format that can be displayed graphically. Limits default
to five files per message, 20 MiB per image, 50 MiB per document/message, and 100 MiB per
video (`files.maxVideoBytes`; without S3 a video is held to the document limit). Videos are
checked by content, not by name — see [`docs/session-file-video.md`](docs/session-file-video.md).

#### Office document previews

DOCX, PPTX, and XLSX previews are optional, because they need a separate renderer pod that
converts the document to PDF. Off by default; enable it with:

```yaml
files:
  officePreview:
    enabled: true
```

Until it is enabled the UI offers those documents as a download and says so, rather than
appearing to have no opinion about them. PDFs, images, Markdown and plain text are previewed
without the renderer, and an agent can read them through its `agenthub_files` MCP tools.

The supplied NGINX Ingress allows upload bodies up to `55m` via
`nginx.ingress.kubernetes.io/proxy-body-size`. Override it through
`ingress.annotations` when an installation needs a different controller-specific value.

Resume recreates the finished session resource with the same selected provider and
billing mode, restores only that provider's state, and then restores selected
authentication. Claude resumes its explicit conversation identifier. Codex resumes the
restored session-local thread and may fall back once to a fresh thread if state is absent
or invalid. Cursor resumes with `--resume` when a chat id is present and may fall back
once to a fresh launch if that chat is missing. OpenClaw resumes from restored
`~/.openclaw` state and/or an explicit session id when the CLI accepts one, with one
fresh-session fallback when state is absent. OpenCode resumes with `--continue`, which picks the
newest top-level session in the restored `~/.opencode` database and starts fresh when there is none.

A **Claude Code** session can also be continued **on your own computer** and handed back: the
**⇩ Continue locally** button on the session page gives a copyable `curl | tar` command (no API
token needed), and the `session_take_local` / `session_hand_back` MCP tools do the same from a local
Claude Code — the stdio server writes the files itself. The session is paused while it runs
locally, so the conversation is never answered in two places (`docs/session-transfer.md`).

A finished or paused **autonomous** session can be continued **interactively** — from the
session page, `POST /api/sessions/{id}/convert`, the remote API, or the `session_convert` MCP
tool. Whether the conversation survives depends on the runtime:

| Runtime | Converted to interactive | Keeps the conversation |
|---|---|---|
| Claude | Workspace or terminal | **yes** — same fixed session id, `--resume` |
| Codex | TUI | **yes** — the thread id recorded in the state archive |
| Cursor | TUI | no — new conversation in the restored workspace |
| OpenClaw | TUI | no — new conversation in the restored workspace |
| OpenCode | TUI | **yes** — `--continue` resumes the newest top-level session in the restored `~/.opencode` database, which is the run's |

Auto-approve is switched off by conversion unless asked to stay: somebody is now there to answer.
Details and the alternatives rejected: [`docs/session-mode-conversion.md`](docs/session-mode-conversion.md).

Provider runtime hooks call the internal notification endpoint when supported; the
backend sets `question_pending=true` and fires the configured webhook. The UI shows a
blinking "waiting for your reply" dot.

Internal callback endpoints (`/internal/...`) use a per-session callback token (header
`X-Agent-Token`), no user auth, and are deliberately not routed through the ingress.
The NetworkPolicy only allows agent egress to the backend.

Browser configuration, trust boundaries, cookie handling, and diagnostics are documented
in [Browser operation and security](docs/browser-security.md).

Agents can request additional network ports at runtime (e.g. egress to Postgres 5432, or
browser→agent for app development) via the built-in `agenthub_network` MCP server; the
session owner approves each request and approved ports become per-session NetworkPolicies.
See [Dynamic network port requests](docs/network-ports.md).

Agents can also start helper containers — a database, a queue, a service under test — with the
`container_run`/`container_list`/`container_logs`/`container_stop` tools of `agenthub_sessions`.
The hub builds each pod itself in a namespace of the session's own, with the session's security
context, Pod Security Admission `restricted`, a ResourceQuota and the session's egress policy;
`sessionContainers.enabled` switches it off. See [Session containers](docs/session-containers.md).

AgentHub can also be driven *as* an MCP server: enable `mcp.enabled` and AI clients create and
steer sessions on behalf of a signed-in user, authenticated through an OAuth 2.1 server the
instance runs itself. Off by default. See [Remote MCP server](docs/mcp-server.md).

## Assumptions

- **Auth**: compatible OIDC providers must issue JWT access tokens and support the client requirements above. Client `agenthub`, claim `preferred_username` as the
  tenant key.
- **Provider access**: each user supplies their own Claude, Codex, Cursor, OpenClaw, or OpenCode subscription
  login or API key. OpenClaw ApiKey billing reuses Anthropic, OpenAI, or Cursor keys.
  Open AgentHub does not issue subscriptions, tokens, or provider
  organization access.
- **Automation** uses a structured default-deny policy. Native provider controls,
  managed hooks, and Cursor `cli-config.json` allowlists supplement Kubernetes isolation;
  they do not replace it.
- **Provider CLI contracts** are pinned and tested by the separate runtime images. A
  provider CLI upgrade may require corresponding driver, hook, and resume changes.
- **S3 path-style** is forced, which self-hosted servers expect. On real AWS, drop `ForcePathStyle`.

## Known limitations / next steps

- **Presigned TTL vs. long runners**: 12 h. If an autonomous session runs longer, a fresh
  PUT URL must be minted before expiry (small refresh endpoint) — noted as a limit today.
- **Artifact helper in the image**: `artifact-url` + upload exist; a convenient
  `s3put <file>` wrapper script is still missing.
- **Workspace state**: deliberately only via `git push` / artifacts; no file-level workspace
  resume (only provider conversation resume through provider-separated state).
- **Job status detail view** for finished CronJob runs (`pods/log`).
- node-pty ABI: builder and runtime image must use the same Node major version (22 here).
- Custom images must be glibc-based (Debian/Ubuntu/Fedora…); Alpine/musl is not supported.
- **OIDC compatibility:** providers that only return opaque access tokens need a compatible identity broker (see the provider notes above).
- Automated tests & coverage reporting are still being built out — the coverage badge will
  light up once the first test suite lands.

## Enterprise

Everything outside `ee/` is free forever (AGPL-3.0) and fully functional without a
license. The **Enterprise edition** adds features for teams — session sharing across your
org, org management, Slack integration — for **€6 / user / month** (excl. VAT) with a
**3-month free trial**. See [pricing](https://open-agenthub.github.io/#pricing) or the
[`ee/` README](ee/README.md).

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) — contributions
require agreeing to our [CLA](.github/CLA.md) (dual licensing under AGPL-3.0 and the
commercial license keeps the open-core model possible).

## License

Open AgentHub is an **open-core** project: the core (everything outside `ee/`) is free
software under the [GNU AGPL-3.0](LICENSE) and fully functional without a license key,
while the code in [`ee/`](ee/) is source-available under the commercial
[Open AgentHub Enterprise License](ee/LICENSE) and powers the enterprise offering
(6 €/user/month excl. VAT, 3-month free trial). Contributions require agreeing to our Contributor
License Agreement — see [CONTRIBUTING.md](CONTRIBUTING.md).

All five default agent runtime images include `python3`, pip and venv from distribution packages.
Create a virtual environment in the workspace for dependencies; see [the decision and size impact](docs/runtime-python.md).
