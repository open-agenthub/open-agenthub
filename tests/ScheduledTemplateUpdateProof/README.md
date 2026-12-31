# A routine made by an older version is brought up to date

Proof for #974 ([`docs/scheduled-run-reports.md`](../../docs/scheduled-run-reports.md)). The hub's own code of the old
version makes two routines on a real kube-apiserver, one with an image of its own. The current code updates them,
and the CronJob controller starts a run before and after.

```bash
export KUBECONFIG=/path/to/kubeconfig   # of a disposable API server, never a cluster in use
old=$(mktemp -d) && git archive v1.40.0 backend ee | tar x -C "$old"
mkdir "$old/tests" && cp -r tests/ScheduledTemplateUpdateProof "$old/tests/"
dotnet run --project "$old/tests/ScheduledTemplateUpdateProof" -- create /tmp/routines.json
dotnet run --project tests/ScheduledTemplateUpdateProof -- update /tmp/routines.json
```

Run `create` before each `update`, which removes the namespace at its end. `/tmp/routines.json` holds the session
records between the two.

Not covered: the value of the variable in the container. The API server accepts the field and the pod carries the
label with its Job's UID, but only a kubelet puts the two together.
