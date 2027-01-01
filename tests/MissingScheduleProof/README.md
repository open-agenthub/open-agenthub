# Routines without a schedule (#1043)

Checks [missing schedules](../../docs/missing-schedules.md) in Chromium against the real hub (two of them), PostgreSQL and a real
kube-apiserver. A proxy inside `proof.mjs`, on port 18001, stands between the hubs and the API server: it counts requests for
CronJobs, and can hold or refuse them.

It checks: a CronJob removed with kubectl is shown and comes back with one press, at 390 and 1440 px in both themes; the hub is
killed between storing a routine and asking for its CronJob; the cluster does not answer at all, or only not the second time;
a suspended routine; presses on both hubs at once; the number of requests with 1 and with 60 routines, one and all missing.

Needs the same as [SessionCreationProof](../SessionCreationProof/README.md), with the same variables. Ports 8080, 8081, 5173 and
18001 must be free. It takes about two minutes. Screenshots go to `OUT`, never into Git.

Not shown: runs of the routines (no kubelet and no CronJob controller), a handover during the check (backend tests).
