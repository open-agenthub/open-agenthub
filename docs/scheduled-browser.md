# The integrated browser in scheduled runs (#785)

Status: design, not built. "Run" is one Job of a scheduled session's CronJob; the web app calls the
session a routine.

| Step | Content |
|---|---|
| A | A browser that could not read its cookies does not replace them. Done in #964, for every session. |
| **B** | **A fresh browser for every run. Nothing is stored and nothing is restored.** |
| C | A browser to sign in, and cookies that go from run to run. Own design review before it is built. |

B is useful alone: pages that need no sign-in, and sites where the agent signs in with a session
secret. This page specifies B and records only what is already decided for C.

## What a person sees (step B)

- **A switch per routine**, *Let this routine use the browser*, off for every new and existing
  routine. Under it: "It works without you and starts signed out every time. If a site asks for a
  code or a captcha, the run cannot continue there." Turned on, it applies from the next run.
- **During a run** the browser pane appears as in any other session, with the same shares: viewers
  watch, collaborators can also control. The form says that people with access see the pages.
- **After the run** the pane closes. The result is in the conversation. If the agent met a sign-in it
  could not pass, its last message says so. The run itself still counts as finished.
- **The administrator** has `browser.scheduled.enabled`, default true. Off, the switch is disabled with
  that reason, no run gets a browser, and one that is running ends within a minute.

Only the owner can change the switch. An agent cannot turn it on: the session tools do not offer the
field and say so.

## Which run is asking

A request for a browser is accepted when all of this holds, read from the Kubernetes API:

1. the callback token belongs to the session in the path;
2. the CronJob `session-{id}` exists, is not being deleted, and lists the Job as active;
3. that Job is owned by this CronJob (UID), is not being deleted, and is neither complete nor failed;
4. exactly one agent pod of that Job (UID) is running and not being deleted, and it has the request's
   source address and this session's token.

`IsLiveScheduledAgentAsync` does 1, 2 and 4 today and answers yes or no. It gets 3 and "exactly one",
and returns the run: Job UID, pod UID, start time. No match is asked again for up to five seconds,
because the active list is written by another process. Two matches are refused, never guessed.
An API server that does not answer means "unknown": the start fails and can be repeated.

Ownership alone is not enough. A Job made by hand from the CronJob is owned by it as well, but the
controller never lists it as active, so it gets no browser. The active list alone is not enough
either, because it can lag behind the Job.

Rejected: a token per run. The template is the same for every run, so handing out such a token
would need this check first. Rejected: trusting the labels, which say nothing about the run.

## The lease belongs to the run

`browser_leases` gets `run_uid` and `agent_pod_uid`, both empty for other sessions, which keep their
behaviour. The rules for a scheduled session:

- **Check inside the lock.** The run is read again after the session's browser lock is held and before
  anything changes. A request that waited there may belong to a run that has ended meanwhile.
- **Reuse** only for the same Job UID and pod UID. Status, dialog and stop check the same.
- **Replace** a lease of another run only after the caller is confirmed as the current run under the
  lock. A mismatch alone never removes anything.
- **Finish** a start only if the lease ID is still the one it began with, as today.
- **Stop** takes the lease ID and compares it under the lock. The reconciler lists leases first and
  stops them later, and in between a new run may have its own.

**The end of a run and the next one.** Runs do not overlap (`concurrencyPolicy: Forbid`), but a run
that missed its time starts about a second after the previous one ends. Its browser can therefore
find the old one still stopping. There is one browser per session, so the new start removes the old
one and waits for it, up to 55 seconds. Today the delete returns after that time even when the pod
is still there. It has to report that instead: the lease and the policies stay, the start fails with
`browser_previous_stopping`, and the reconciler goes on. Without cookies to save, a browser
normally stops within seconds.

**A late callback.** The runtime posts its final status once, without a retry, and the token is the
same for every run. The pod gets its Job UID through the downward API and sends it along. When the
CronJob lists another run as active and not this one, the hub ignores the whole callback: no status,
no question cleared, no notification, no browser stopped. When the run cannot be determined,
because the image is older or the API server does not answer, the status is handled as today and the
browser is left to the reconciler. The value is no credential: the browser check above does not use it.

Rejected: a browser per run with its own name. It would need no waiting, but two could run side by
side, twice the memory for an overlap that is excluded otherwise. Rejected: an owner reference from
the browser to the Job. Finished Jobs are kept for the history, so nothing would be collected at the
end of the run.

## Network

For runs, the policies select the agent pod by `batch.kubernetes.io/controller-uid`, together with
the session label, in both directions of CDP and of the preview ports. The browser side is selected
by its lease label. No policy names an address: a finished pod keeps its address in its status, and
the next run can get the same one. The label selects the Job, not one pod, which is enough here
because `backoffLimit: 0` gives a Job no second pod, and the check above refuses two.

An address and a label cannot be combined in one rule; the API server refuses it. Other sessions keep
their policies.

## What happens when

| Event | Result |
|---|---|
| Run ends | Its status callback stops its own lease before the pod exits. |
| Run is killed, no callback | The reconciler finds that the Job is no longer live and stops that lease. For leases of runs it looks every minute. |
| Next run asks first | It replaces the old lease as described above. |
| Agent is done with the browser, run goes on | The instructions tell the agent to call `browser_stop`. Otherwise the browser stays until the run ends. |
| Browser does not start | `browser_start` fails with the known code (`unschedulable`, `image_pull`, `startup_timeout`) after at most 90 seconds, plus the wait for an old browser. The run goes on and can try again. |
| Browser dies during the run, for example out of memory | The next call fails, and `browser_start` gives a new, signed-out one. |
| Job reaches its six hours | The Job ends the agent, the reconciler the browser. As a second limit the browser pod gets `activeDeadlineSeconds`, the time the Job has left. |
| Hub restarts | The lease is in the database; the reconciler continues. |
| API server does not answer | Nothing is stopped or replaced. Unknown is not gone. |
| Routine deleted, or moved with its run stopped | The browser is stopped with the run. |
| Handover | A running browser blocks it, as for other sessions. |

## Nothing stored

The browser of a run gets an empty callback address. The supervisor then asks for no storage
addresses, so it neither restores nor saves, also not when it stops. The hub refuses to issue storage
addresses for a lease with a `run_uid` as well, so a mistake in the pod cannot store anything. The
profile lies in an `emptyDir` and goes with the pod.

## Nobody is watching

With `AGENTHUB_BROWSER_UNATTENDED=1` the browser server's instructions and the capability text no
longer say that a person watches. They say: nobody can help; do not solve a captcha, guess a code or
repeat a refused password; write in the result what was missing; stop the browser when done.

This is an instruction, not a guarantee, and a run that gave up still reports success. A tool that
ends the run as failed with a fixed reason (`browser_blocked`) was planned for B. It is a separate
step now: it touches the exit code of five runtimes and must survive a restart of the hub, and B is
useful without it. Asking a person and waiting for the answer is a later step too.

Pages nobody has checked, automatic approval and no witness come together here, and a page can try to
instruct the agent. That is why the switch is off by default. Allow list, auto-approve and sharing
policy apply unchanged. With auto-approve off, browser tools have to be on the allow list, or they
are denied; the form says so next to the switch.

## Cost

| Per run, chart defaults | Reserved | Limit |
|---|---|---|
| Agent pod | 1 GiB | 4 GiB |
| Browser pod | 512 MiB, 0.25 CPU | 2 GiB, 1 CPU |

- One more pod per run, only from the first browser call on, and at most one per routine.
- Ten routines at 08:00 that all use the browser reserve 15 GiB and may use up to 60 GiB. Between the
  two lies the risk: a node that runs out of memory ends pods, and those can be other people's
  sessions. The browser's shared memory (up to 512 MiB) counts towards its limit.
- What limits this today is a namespace quota, the browser's own limit and different start times. A
  quota refuses agent pods as well.
- B does not add a cap on browsers in runs. Whether one is needed is decided with numbers: the proof
  of B measures the peak memory of one run on ordinary pages.

## Decided for step C

- Cookies are stored as versions, with one pointer to the current one that is changed only if it is
  still the expected one. A late upload can then not replace a newer state, and *Saved* is shown for
  the final upload of the sign-in, not for any upload.
- Opening the sign-in browser and starting a run take the same lock, so only one of them has it.
- Only the owner sees or controls the sign-in browser, checked again under the lock and for streams
  already open. No agent can reach it.
- A handover never takes a routine's cookies along. The new owner signs in again.

## Changes in step B

Session record and API (`browser`, scheduled only, default false), CronJob template (switch, run ID,
unattended flag, through the existing pinned patch), run check, lease columns, `EnsureAsync`, stop by
lease, reconciler, delete that reports failure, policies for runs, status callback, two texts in the
runtime, the switch in the form and on the routine page, the chart value, and the docs here and on the
website. No new permissions.

## What is known, and how

**Proven** with a real kube-apiserver 1.34.1 and its CronJob and Job controllers. Pod phase and address
were written by the test, because there was no kubelet.

| Claim | Observed |
|---|---|
| The pod label is the Job's UID | Yes; the pod is owned by the Job and the Job by the CronJob, each as controller |
| A Job made by hand | Owned by the CronJob, never listed as active, refused by today's check |
| Today's check with a wrong address, a wrong token, only the labels, or a pod being deleted | Refused each time |
| A pod that copies the Job UID label | The Job controller removed it |
| A pod deleted under its Job | The Job fails, no second pod |
| Forbid | One Job while the run went past its next time; the next pod 1.2 s after the end |
| Finished pod | Still there, with its address. The Job UID label selected only the first run's pod, the session label both |
| Active list | Already contained the Job when the pod was first seen (one observation) |
| Policy by the Job UID label; address and label in one rule | Accepted; refused |
| `activeDeadlineSeconds` on a single pod | Accepted, can be shortened, not extended |
| Run ID through the downward API | The pod is accepted; the value itself needs a kubelet |
| Permissions of the chart's service account | Everything B needs is there: get and list CronJobs, Jobs and pods, create and delete pods and policies |

**Proven** with the supervisor of step A and the one before it: with an empty callback address there is
no request at all, neither at the start nor at a save nor at the stop.

**From reading the code**: the order of lock, lease and delete, the callback's side effects, and that the
browser pane follows the lease in a routine too.

**Open until B is built or run on a real cluster**: that a network plugin enforces these policies, that a
kubelet ends the browser at its deadline, a lost node whose old pod is still running, other
Kubernetes versions, and the memory of a real run.

## Proof of step B

- Run check and lease against a real API server and PostgreSQL: older run, Job made by hand, reused
  address, two matching pods, a request that waits in the lock while the run changes, a reconciler
  that stops a lease just replaced, a delete that does not finish.
- A late callback with the next run active: status, questions, notifications and browser unchanged.
- The real browser image: two runs in a row, the second signed out, no request to the storage.
- Policies on a cluster with a network plugin, including the next run on the same address.
- Memory: agent and browser together, idle and on ordinary pages.
- The pane during a run and the switch, at 1440 and 390 pixels.
