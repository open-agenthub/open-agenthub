# Single-host Podman pilot

`AgentHub:Runtime=Podman` is an experimental Linux execution driver, not a
Kubernetes emulator or a separate scheduler. With no setting, Kubernetes remains
the default. No kubeconfig or Kubernetes API is needed for the pilot. The API
uses the generated workload spec, runs the init containers in order, and starts
the unmodified Node agent protocol on the pod's bridge IP. The existing S3 client,
session archive format, Git account model and PostgreSQL session store are shared.

## Boundary

Run **one backend per dedicated, disposable Linux VM** with synthetic accounts.
Do not enable on a shared production host or for mutually untrusted users. The
API can invoke local Podman (rootful in the lab). A bridge is not a network
policy. Block unrelated private networks, services on the host and cross-session
traffic separately. Allow only the required DNS, Git, S3, callback and provider
traffic. Do not expose internal routes publicly. Use a separate database and
bucket per installation. Do not point the backend at existing Kubernetes data.

Only use trusted, preloaded images. The driver requires UID 1000, drops Linux
capabilities, uses `no-new-privileges`, limits CPU, memory and process count,
and allocates a user namespace per pod. It does not implement schedules,
custom/root images, persistent workspaces, browser or helper pods, dynamic
network grants, or admission checks for provider replacement. Workspaces are
ephemeral: push your changes before pausing. Restart sessions after changing
file secrets: bind mounts do not implement Kubernetes live projection updates.
The control plane protects stored credentials with its certificate-backed data
protection keys. Podman secret projections are local runtime data, not a vault.
Treat VM storage, backups, logs and access to Podman as privileged.

## Lab setup

1. Install Linux Podman 5, catatonit, a bridge network backend and DNS helper.
   Configure non-overlapping `containers` subuid/subgid ranges for `--userns=auto`.
   Use a dedicated bridge, e.g. `podman network create --subnet 10.89.45.0/24
   --gateway 10.89.45.1 agenthub`. Verify the API host can reach pod IPs.
   Keep the Podman monitors in a lifecycle independent of the API process.
2. Provision PostgreSQL and a local single-node Garage instance. Assign its
   node a layout, create a private bucket and authorize a dedicated key for
   read/write and the bucket operations required by the S3 client. Use an
   endpoint reachable by **both** the host and the session, not localhost.
3. Build the runtime with the repository's Dockerfile and `agent-runtime` as
   build context. For example, use `podman build --build-arg TARGETARCH=arm64 -f
   agent-runtime/codex/Dockerfile -t localhost/agenthub-codex:pilot agent-runtime`
   on Linux arm64. Use `amd64` on x86-64. The driver never pulls at session start.
4. Configure the normal database, authentication and S3 settings. Provide
   `ConnectionStrings__Postgres`, `DataProtection__CertificatePem`,
   `DataProtection__PrivateKeyPem`, `Auth__ApiKey`, `S3__AccessKey`,
   `S3__SecretKey` and `Git__StateKey` via a private service environment.
   Configure public origin and the registered callback consistently. A minimal
   non-secret example (use appropriate addresses and TLS for your network):

   ```ini
   AgentHub__Runtime=Podman
   Podman__Network=agenthub
   AgentHub__CallbackBaseUrl=http://10.89.45.1:8082
   ASPNETCORE_URLS=http://127.0.0.1:8082;http://10.89.45.1:8082
   AgentHub__CodexAgentImage=localhost/agenthub-codex:pilot
   AgentHub__GitCloneImage=localhost/agenthub-codex:pilot
   S3__ServiceUrl=http://10.89.45.2:3900
   S3__Bucket=agenthub
   S3__Region=garage
   ```

   Optional `Podman:Hosts` maps host names to IPs for lab DNS. A private CA
   needs to be trusted by both the backend and the clone and agent images.
5. Publish the .NET 10 backend for Linux and run it on this host. Build the
   frontend as usual and proxy its API and WebSocket requests to the backend.

## Acceptance

In a dedicated lab with `websockets` 14+ for Python run on the API host, as the same Podman user:

```sh
python3 scripts/smoke-podman.py --key-file /run/credentials/hub-key
```

This creates a real interactive Codex session, checks that the workspace is
writable, reads a terminal frame, pauses and resumes into a distinct
execution, checks resource cleanup and leaves the record paused. Verify archive
objects separately in Garage. This does not send an inference request. An API-only
restart should preserve the running pod ID and allow reconnecting. A machine
restart, interrupted initialization or a failed cleanup can require manual
reconciliation of pods, `agenthub-<pod-id>-*` secrets, labeled volumes and
`/run/agenthub/<pod-id>` projections. Inspect these before retiring the VM.

## Identifying the execution runtime

`GET /api/config` distinguishes `supportedRuntimes` (drivers included in the
build) from `runtime` (the one selected at startup). `capabilities` reflects
that driver's effective policy, not the union of what the drivers could do.
The existing `browserEnabled` flag is retained for older clients. Administrators can view this under Settings
→ Admin → Execution runtime. Session details use `runtime` on the session
response, not a guess based on its image or the host's installed tools.

One API instance uses one driver for its entire session store. Having Podman
and a kubeconfig on the same host does not enable routing or failover. Use
separate instances and stores to run both; do not switch a populated store
between drivers. Mixed scheduling would need a stored runtime assignment
followed by every operation, including resume, credential delivery and cleanup.

For Podman, `/api/agents/allowed` also excludes agents whose image setting is
empty (for Claude, clear both `ClaudeAgentImage` and the legacy `AgentImage`).
This is a configuration check, not an image pull or a health probe. Only list
images that the operator has preloaded. Account restrictions still apply.
