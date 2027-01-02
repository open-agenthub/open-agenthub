# The integrated browser in scheduled runs (#785)

Status: B1 and B2 are built, C is not. "Run" is one Job of a scheduled session's CronJob; the web app calls the
session a routine.

| Step | Content |
|---|---|
| A | A browser that could not read its cookies does not replace them. Done in #964, for every session. |
| **B1** | **A report of a run changes only that run's state** (#974). Useful without the browser, and not a precondition for B2. |
| **B2** | **A fresh browser for every run. Nothing is stored and nothing is restored.** |
| C | A browser to sign in, and cookies that go from run to run. Own design review before it is built. |

B1 and B2 are two pull requests, together "step B" here. B is useful alone: pages that need no sign-in,
and sites where the agent signs in with a session secret. This page specifies B and records only what is
already decided for C.

## What a person sees (step B)

- **A switch per routine**, *Let this routine use the browser*, off for every new and existing
  routine. Under it: "It works without you and starts signed out every time. If a site asks for a
  code or a captcha, the run cannot continue there." Turned on, it applies from the next run.
- **During a run** the browser pane appears as in any other session, with the same shares: viewers
  watch, collaborators can also control. The form says that people with access see the pages.
- **After the run** the pane closes. The result is in the conversation. If a sign-in stopped the agent,
  the result has to begin with that: "Stopped at a sign-in: example.com asked for a code." The same
  text goes out with the completion message in chat. If the task could not be done because of it, the run
  counts as failed and gives the site and what to do instead (see *A run that cannot go on*).
- **The administrator** has `browser.scheduled.enabled`, default true. Off, the switch is disabled with
  that reason, no run gets a browser, and the reconciler ends one that is running. It does the same,
  within minutes, when the owner turns the switch off during a run. A second value,
  `browser.scheduled.maxRunning`, default 5, limits how many runs have a browser at the same time.

The switch gives a run the browser, not the permission to use it. With auto-approve off the browser tools must be on the
allow list, for every agent: no permission is granted automatically. The dialog says so at the switch. Adding them to the list
by itself was rejected: the owner would give a permission without having seen it.

Only the owner can change the switch. An agent cannot turn it on: the session tools do not offer the
field and say so.

## Which run is asking

A request for a browser is accepted when all of this holds, read from the Kubernetes API:

1. the callback token belongs to the session in the path;
2. the CronJob `session-{id}` exists, is not being deleted, and lists the Job as active;
3. of the listed Jobs, exactly one is owned by this CronJob (UID), is not being deleted, and is neither
   complete nor failed. This is counted before the request's address is looked at: with two live Jobs
   each request would otherwise match its own, and the two runs would take the browser from each other;
4. exactly one agent pod of that Job (UID) is running and not being deleted, and it has the request's
   source address and this session's token.

`FindRunAsync` answers with the run: Job UID, pod UID and when the Job ends. No match is asked again for up to five
seconds, because the active list is written by another process. Two matches are refused, never
guessed. An API server that does not answer means "unknown": the start fails and can be repeated.

Ownership alone is not enough. A Job made by hand from the CronJob is owned by it as well, but the
controller never lists it as active, so it gets no browser. The active list alone is not enough
either, because it can lag behind the Job.

Rejected: a token per run. The template is the same for every run, so handing out such a token
would need this check first. Rejected: trusting the labels, which say nothing about the run.

## A report belongs to its run (B1, #974)

The token is the same for every run, and today a final report changes whatever run the session has by
then: it sets the status, clears an open question, sends the completion message and stops the
browser. Checking first and writing afterwards does not help, because the next run can begin in
between. The session therefore records its current run, `run_uid` with the creation time of the Job and
whether it has ended.

- **The pod says which run it is.** It gets its Job UID and pod UID through the downward API and sends them
  with `status`, `turn-started` and `notify`. They are no credential: the check above does not use them.
- **A run unknown to the hub** is admitted by the check above, and only if its Job is newer than the
  recorded one. So a delayed first report of an older run is dropped. If the API server does not
  answer, the hub answers 503 and the runtime repeats the report for up to a minute.
  A Job made by hand is not a current run, so its reports change nothing.
- **A run already recorded** needs no API server. All database effects of a report, that is status,
  question, interruption and completion message, are one transaction that begins with an update on
  `run_uid` and "not ended". If that changes no row, nothing else happens. The row lock orders two
  replicas. Notifications go out after the commit.
- **A report without a run**, from an older image, is handled as today as long as the session has no
  recorded run. So older images can report their end. Once a run is recorded such a report is
  dropped. When a routine is set back to an older image, the recorded run is cleared with it.

**B2 does not need B1.** What B2 guarantees by itself is that a late report never touches the next run's
browser: the hub stops a lease only if both the Job UID and the pod UID of the report match it. The
pod UID matters when a Job got a new pod that already has its own browser. A report without them
stops nothing, and the reconciler cleans up. Status, question and completion message of the next run
are protected by B1 only.

Usage and transcript uploads stay as they are; they are not part of B.

Rejected: ignoring a report when the CronJob lists another run. That is a check before the write,
with the gap described above, and it needs the API server for every report.

## The lease belongs to the run

`browser_leases` gets `run_uid` and `agent_pod_uid`, both empty for other sessions, which keep their
behaviour. The rules for a scheduled session:

- **The request names its run and pod** (`X-Agent-Run`, `X-Agent-Pod`), and the hub compares both with the pod it finds
  at the address. Neither is enough alone. The IDs are no secret, and an address can already be the next run's when a late
  request of the previous one is looked at. A run that names none has an older runtime and is refused with
  `browser_runtime_outdated`.
- **Check inside the lock.** The run is read again after the session's browser lock is held and before
  anything changes, and has to be the one that was authorized. A request that waited there may belong to a run that has
  ended meanwhile, and its address to another.
- **One reading.** Status, dialog and stop use the lease they checked and do not look up the session's browser again. A
  dialog request also names the lease to the browser, which refuses another's (409), because the address can change hands
  on the way. Holding the lock for the request instead would occupy one of its few connections for seconds.
- **Reuse** only for the same Job UID and pod UID. Status, dialog and stop check the same. If the Job
  has a new pod, that pod gets a new browser and the old lease is stopped, once the old pod is gone.
- **Replace** a lease of another run only after the caller is confirmed as the current run under the
  lock. A mismatch alone never removes anything.
- **Finish** a start only if the lease ID is still the one it began with, as today.
- **Stop** takes the lease ID and compares it under the lock. The reconciler lists leases first and
  stops them later, and in between a new run may have its own.
- **Delete** the pod and each policy by name and UID. They have the same names in every run, and a
  delete that timed out can arrive after the new ones exist. The API server refuses it then, and the
  hub reads again instead of repeating it.

**The end of a run and the next one.** Runs normally do not overlap (`concurrencyPolicy: Forbid`; the
check above refuses two if it happens), but a run that missed its time starts about a second after the
previous one ends. Its browser can therefore find the old one still stopping. There is one browser per
session, so the new start removes the old one and waits for it, up to 55 seconds. The delete
reports when the pod is still there after that time: the lease and the policies stay, the start fails with `browser_previous_stopping`, and the reconciler goes on. The same
code tells a run that asks while the reconciler or another hub is already waiting for the old browser.
Without cookies to save, a browser normally stops within seconds.

**A deleted session** keeps its lease until the browser is confirmed gone, so that the limit counts it; the table no longer
follows the session's row. The agent is stopped before the browser, or it could start another in between, and a lease is only
stored for a session that exists. The reconciler removes what is left. Other sessions are not counted, and a browser of
theirs that stays behind is removed by the reconciler as before.

Rejected: a browser per run with its own name. It would need no waiting, but two could run side by
side, twice the memory for an overlap that is excluded otherwise. Rejected: an owner reference from
the browser to the Job. Finished Jobs are kept for the history, so nothing would be collected at the
end of the run.

## Network

For runs, the policies select the agent pod by `batch.kubernetes.io/controller-uid`, together with
the session label, in both directions of CDP and of the preview ports. The browser side is selected
by its lease label. No policy names an address: a finished pod keeps its address in its status, and
the next run can get the same one. The label selects the Job, not one pod: the network boundary is the
run. Kubernetes does not promise that a Job has only one pod, not even with `backoffLimit: 0`. A second
pod of the same run could therefore reach the browser's port, but it gets no address from the hub,
because the check above wants exactly one pod.

An address and a label cannot be combined in one rule; the API server refuses it. Other sessions keep
their policies.

## What happens when

| Event | Result |
|---|---|
| Run ends | Its status callback stops its own lease before the pod exits. |
| Run is killed, no callback | The reconciler finds that the Job is no longer live and stops that lease. For leases of runs it looks every minute; that is a target while the API server answers, not a promise. |
| Next run asks first | It replaces the old lease as described above. |
| Agent is done with the browser, run goes on | The instructions tell the agent to call `browser_stop`. Otherwise the browser stays until the run ends. |
| Browser does not start | `browser_start` fails after at most 90 seconds, plus the wait for an old browser, with a code (`unschedulable`, `image_pull`, `startup_timeout`). The run goes on and can try again. |
| Too many browsers | `browser_start` fails at once with `browser_limit_reached`: "Too many browsers are running. Try again later." No queue. |
| Browser dies during the run, for example out of memory | The next call fails, and `browser_start` gives a new, signed-out one. |
| Job reaches its six hours | The Job ends the agent, the reconciler the browser. As a second limit the browser pod gets `activeDeadlineSeconds`, the time the Job has left. |
| Hub restarts | The lease is in the database; the reconciler continues. |
| A sign-in, a code or a captcha makes the task impossible | The agent calls `browser_blocked`. Its browser is closed, the run gets no other one and ends as failed. |
| API server does not answer | Nothing is stopped or replaced. Unknown is not gone. |
| Routine deleted, or moved with its run stopped | The browser is stopped with the run. |
| Handover | A running browser blocks it, as for other sessions. |

The hub answers with one of a fixed list of codes, and the browser server passes on what is on that list,
with a text of its own, and nothing else. Before, the agent received only `browser_backend_http_500`.

## Nothing stored

The browser of a run gets an empty callback address. The supervisor then asks for no storage
addresses, so it neither restores nor saves, also not when it stops. The hub refuses to issue storage
addresses for a lease with a `run_uid` as well, so a mistake in the pod cannot store anything. The
profile lies in an `emptyDir` and goes with the pod.

## Nobody is watching

In a run (`AGENTHUB_MODE` is `Scheduled`) the browser server's instructions and the capability text do
not say that a person watches. They say: nobody can help; do not solve a captcha, guess a code or
repeat a refused password; stop the browser when done. If a sign-in, a code or a captcha makes the task
impossible, call `browser_blocked`, then begin the last message with "Stopped at a sign-in:", the site and
what it asked for.

The texts come with the runtime image, so switching the browser on also updates the runtime of a routine that has an
older one, in the same patch and from its next run. A hint to press *Update now* first would be missed, and an older
runtime gets no browser: it does not name its run. An image of the owner's own is left alone, and the dialog says that.

Rejected: a flag of its own in the template. Every template already says the mode, so a second value
could only be missing from an old one or contradict it.

This is an instruction, not a guarantee. An agent that gives up without calling the tool leaves a run that
counts as finished. The proof of B2 checked the sentence with the pinned Claude Code only; the other CLIs get
the same text. Asking a person and waiting for the answer is a later step.

Pages nobody has checked, automatic approval and no witness come together here, and a page can try to
instruct the agent. That is why the switch is off by default. Allow list, auto-approve and sharing
policy apply unchanged. With auto-approve off, browser tools have to be on the allow list, or they
are denied; the form says so next to the switch.

## A run that cannot go on (#975)

A run that stopped at a sign-in used to count as finished, so its owner learned it only by reading the
result. The agent can now say so with `browser_blocked` and one of three words: `sign_in`, `code` or
`captcha`. Only a run has this tool.

- **The hub writes the reason.** For example: "The run stopped: example.com asks for a code. Do the task in a
  session and enter the code in its browser." The agent chooses the word and nothing else. A page can instruct
  the agent, and a free text would carry the page's words into a message that the owner trusts.
- **The site is the host of the open page**, asked from the browser by the hub, never the path or the query,
  which can hold tokens. A name outside ASCII is shown in its `xn--` form, so that it cannot imitate another. Without
  an answer from the browser the text says "a website".
- **The text says what is possible today.** Nobody can sign in for a routine before step C, so for a
  sign-in it names the browser secret and a session.
- **The block belongs to the run and is final.** It is stored with the run's UID (`run_blocked_uid`,
  `run_blocked_reason`), under the lock of a browser start and after the run was read again. A later start of
  the same run is refused with `browser_run_blocked`, also by another hub, after a restart and for a second pod of
  the Job. The next run has another UID and is not affected. A late request of an earlier run is refused.
- **Stored first, then closed.** If the hub ends in between, the reconciler closes the browser.
- **The agent may finish its turn.** Its last message goes out with the reason, so what it has done so far is
  not lost.
- **The run ends as failed, whatever the agent's exit code.** The hub turns the final report into a failure
  and answers it with `{"status":"Failed"}`; the pod then exits with 1, so that the Job fails too. All
  runtimes report their end in one place, so none needs a change of its own. A block that arrives while the
  end is being handled makes the pod repeat its report. So does an answer that breaks off; if no whole one follows
  within the minute, the pod exits with 1, because the hub answers 200 only for a failed run. The Job does not
  retry this failed exit (`backoffLimit: 0`, `restartPolicy: Never`).

A run with a complete result that calls the tool late counts as failed too. The tool's text therefore says that it is
for a task that cannot be done, not for one source of several.

With auto-approve off, the tool has to be on the allow list like the other browser tools. Without it, and with an older
runtime, which does not have the tool, a run ends as before.

Rejected: recognising the sentence "Stopped at a sign-in:" in the last message. It is free text, in any language, and a
page can contain it. Rejected: ending the pod at once. The text of what was done would be lost. Rejected: lifting the
block when the agent tries again. The person would read "failed" for a run that then went on.

Proven with two hubs, a hub killed between the block and the end, the real Claude Code with a stand-in for the model, and
a real Chromium: [`tests/BrowserBlockedProof`](../tests/BrowserBlockedProof/README.md).

## Cost

| Per run, chart defaults | Reserved | Limit |
|---|---|---|
| Agent pod | 1 GiB | 4 GiB |
| Browser pod | 512 MiB, 0.25 CPU | 2 GiB, 1 CPU |

- One more pod per run, only from the first browser call on, and at most one per routine.
- Ten routines at 08:00 that all use the browser reserve 15 GiB and may use up to 60 GiB. Between the
  two lies the risk: a node that runs out of memory ends pods, and those can be other people's
  sessions. The browser's shared memory (up to 512 MiB) counts towards its limit.
- **The limit.** At most `browser.scheduled.maxRunning` runs of the instance have a browser, 5 by
  default: 2.5 GiB reserved and up to 10 GiB for browsers. A lease counts until its pod is confirmed
  gone. Browsers of other sessions neither count nor are limited.
- **Where it is checked.** In the transaction that creates the lease, under one short lock for the
  whole instance. The lock of a browser start is one per session, so under that alone forty starts at
  once all found room. It is held for the count and the insert only, never while a pod starts.
- **Measured** (`tests/ScheduledBrowserProof`): Chromium alone takes about 340 MiB on an empty page, 400 to 670
  MiB on ordinary pages and 880 MiB on a video portal. So a run often needs more than it reserves and stays
  far below its limit. Five browsers on such pages need 2 to 4.5 GiB; the default stays.
- A namespace quota also works, but it refuses agent pods as well.

Rejected: a queue. The run already holds its agent pod while it would wait.

## Decided for step C

- Cookies are stored as versions, with one pointer to the current one that is changed only if it is
  still the expected one. A late upload can then not replace a newer state, and *Saved* is shown for
  the final upload of the sign-in, not for any upload.
- Opening the sign-in browser and starting a run take the same lock, so only one of them has it.
- Only the owner sees or controls the sign-in browser, checked again under the lock and for streams
  already open. No agent can reach it.
- A handover never takes a routine's cookies along. The new owner signs in again.

## Changes in step B

**B1:** run check, the recorded run on the session, run ID in the CronJob template, the three callbacks,
and the runtime that sends the ID and repeats after a 503.

**B2:** `scheduledBrowser` on the session and in the API (scheduled only, default false), the switch
in the template through the existing pinned patch, lease columns, `EnsureAsync`, limit, stop by
lease, reconciler, delete by UID that reports failure, policies for runs, error codes, the texts in the
runtime, the run's IDs in its final report if B1 is not there yet, the switch in the form and on the routine page, two chart values, and the docs here and on
the website.

No new permissions in either.

## What is known, and how

**Proven** with a real kube-apiserver 1.34.1 and its CronJob and Job controllers. Pod phase and address
were written by the test, because there was no kubelet.

| Claim | Observed |
|---|---|
| The pod label is the Job's UID | Yes; the pod is owned by the Job and the Job by the CronJob, each as controller |
| A Job made by hand | Owned by the CronJob, never listed as active, refused by today's check |
| Today's check with a wrong address, a wrong token, only the labels, or a pod being deleted | Refused each time |
| A pod that copies the Job UID label | The Job controller removed it |
| A pod deleted under its Job | The Job fails, no second pod (one observation, not a promise of Kubernetes) |
| A delete with the UID of an earlier object of the same name | Refused with a conflict, for a pod and for a policy; the new object stays |
| Forbid | One Job while the run went past its next time; the next pod 1.2 s after the end |
| Finished pod | Still there, with its address. The Job UID label selected only the first run's pod, the session label both |
| Active list | Already contained the Job when the pod was first seen (one observation) |
| Policy by the Job UID label; address and label in one rule | Accepted; refused |
| `activeDeadlineSeconds` on a single pod | Accepted, can be shortened, not extended |
| Run ID through the downward API | The pod is accepted; the value itself needs a kubelet |
| Permissions of the chart's service account | Everything B needs is there: get and list CronJobs, Jobs and pods, create and delete pods and policies |

**Proven** with a real PostgreSQL 15, on tables reduced to the columns that matter:

| Claim | Observed |
|---|---|
| Limit of 5 with 40 starts at once | Per-session lock only: 40 started. With one shared lock: 5 started, all 40 answered in 33 ms |
| Final report of a run held back until the next one runs and has asked a question | Changes no row; status and question of the next run stay |
| Delayed first report of an older run | Changes no row |
| Final report sent twice | Takes effect once |

**Proven** with the supervisor of step A and the one before it: with an empty callback address there is
no request at all, neither at the start nor at a save nor at the stop.

**From reading the code**: the order of lock, lease and delete, the callback's side effects, and that the
browser pane follows the lease in a routine too. That an agent receives only an HTTP status for a
failed start was read in the browser server and its client.

**Proven for B2** with the hub's own code on a real API server and PostgreSQL, and with a real Chromium: see
[`tests/ScheduledBrowserProof`](../tests/ScheduledBrowserProof/README.md).

**Open until B runs on a real cluster**: that a network plugin enforces these policies, that a
kubelet ends the browser at its deadline, a lost node whose old pod is still running, other
Kubernetes versions, and the memory of a whole browser pod in a real run.

## Proof of step B

- B1, with a real API server, PostgreSQL and two hubs: a final handler held back across the start of the
  next run; delayed first report; report without a run, before and after one is recorded; API server
  away at the first and at the final report.
- B2, run check and lease: older run, Job made by hand, two live Jobs, a second pod of one Job, reused
  address, a request that waits in the lock while the run changes, a final report of a replaced pod held
  back until the new pod has its browser, a reconciler that stops a lease just
  replaced, a delete that does not finish, a delete that arrives late.
- The limit with two hubs, and the text and codes the agent receives.
- The real browser image: two runs in a row, the second signed out, no request to the storage.
- Policies on a cluster with a network plugin, including the next run on the same address.
- Memory: agent and browser together, idle and on ordinary pages.
- The pane during a run and the switch, at 1440 and 390 pixels.
