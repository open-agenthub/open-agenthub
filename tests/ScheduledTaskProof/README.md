# A scheduled session's task on the real backend (#724)

`run.cjs` drives the session browser against the branch's real backend (OIDC, Postgres, rootless
kube-apiserver with the `job,cronjob` controllers) and checks:

- the task is on the "Session is waiting for its schedule" view, clamped to three lines with
  "Show all", and in the ⋯ session details;
- Edit session shows it editable; a blank task blocks Save; the saved task is in the CronJob
  template, a Job already started keeps the old one, and the next Job and its pod get the new one
  (the first run is deleted as a stand-in for finishing, since without a kubelet it stays Pending);
- Duplicate prefills it, and the copy's CronJob carries the edited text;
- review fixes (#728): the waiting notice does not mention a conversation "above" when none is
  saved; in ⋯ the task has its own "Edit task" link inside the viewport at 1440 and 390; a long
  task (46 lines) opened in ⋯ is a focusable region whose last line the End key reaches, closes
  again and Escape returns to ⋯; Edit session follows a task changed elsewhere while untouched,
  and holds an edited one with a "changed elsewhere" notice (Save disabled until resolved);
  Duplicate on a phone has no control under 44 px, and Tab never leaves focus under its footer;
  its hint says a scheduled copy is a second recurring session and gives the next run;
- a Viewer (Enterprise share) gets no `prompt` in the session record, no task on the waiting view,
  no Edit session, and a 404 for a PATCH with a prompt; the CronJob is unchanged.

Every theme and width is screenshotted, and the task toggle, task fields and Save/Duplicate
buttons are measured for 24/44 px and occlusion (`report.json`).

## Run

Rig as in `../OnboardingProof/README.md` (identity, Vite, `backend.mjs`), with the
kube-controller-manager started with `job,cronjob`. Sharing needs a licence: in a throwaway
detached worktree, replace `EnterpriseLicense.PublicKeyPem` with the public half of a local P-256
key, build that backend for the rig only and never commit it, then pass the private key as
`LICENSE_KEY` (the VIEWER user must be in `Ee:Admins`, alice in `backend.mjs`).

```sh
LICENSE_KEY=<p256 key.pem> NODE_PATH=/opt/session-agent/node_modules CDP=http://<browser-pod>:9222 \
UI=https://<pod-ip>:5173 KUBECTL=kubectl KUBECONFIG_ADMIN=<rig>/kubeconfig OUT=<dir> \
USER_NAME=carol VIEWER=alice node run.cjs
```

`SHOTS_ONLY=1 SESSION=<id>` with the same user takes only the screenshots, e.g. against main's
frontend for a before/after comparison.

## Not covered

A run executing the task: there is no kubelet, so the proof stops at the pod spec the next run
would start with (`AGENTHUB_PROMPT` in its environment).

For the save race, set AGENTHUB_TEST_POSTGRES_CONNECTION_STRING to a disposable database
and run `dotnet test tests/AgentHub.Api.Tests --filter FullyQualifiedName~TaskRaceTests`.
Two HTTP PATCH requests use the production controller, service, lock and store with a local
Kubernetes API stand-in. The losing edit also retries after the lock is free.
