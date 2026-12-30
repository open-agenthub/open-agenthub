# The integrated browser in scheduled runs (#785)

Status: design, not built. "Run" is one Job of a scheduled session's CronJob; the web app calls the
session a routine.

## In short

| Question | Recommendation |
|---|---|
| Who may have the browser | The live pod of the Job that the session's CronJob lists as active. The lease is bound to that Job. |
| How many | One per session, never shared by two runs. A new run replaces what an older one left. |
| Cookies | The session's existing cookie object, carried from run to run. A failed restore no longer overwrites it. |
| First sign-in | The owner opens a *sign-in browser* on the routine. No agent is connected to it. |
| Nobody watching | A new tool, `browser_blocked`, ends the browser and makes the run fail with a fixed reason. |
| Who decides | A switch per routine, off unless chosen, and an instance switch for the administrator. |

## What stands in the way today

Lifting the three `Mode == Scheduled` checks is not enough. Four things behind them assume a
session with one fixed pod:

1. **Reuse.** `EnsureAsync` returns a Running lease to whoever asks. The lease's CDP policy names
   the address of the pod that started it, so the next run would get an endpoint it cannot reach.
2. **Cleanup by session status.** The reconciler keeps a browser while the session is Pending or
   Running. A run killed without its last callback (out of memory, lost node) leaves the status at
   Running, and its browser would stay until the next run or the session's deletion.
3. **Late callbacks.** The callback token belongs to the session, not to the run. A delayed
   "Succeeded" from one run stops whatever browser the session has by then.
4. **Cookie restore.** When the restore fails for any reason, the browser starts with an empty jar
   and the next checkpoint saves that jar. A person signs in again; a routine stays signed out.

## 1. Identity

A browser request from a scheduled session is accepted when all of this holds, read from the
Kubernetes API for that request:

- the callback token belongs to the session in the path;
- the CronJob `session-{id}` exists, is not being deleted, and lists the Job under `status.active`;
- a Running pod, not being deleted, has the request's source address, this session's labels, that
  Job (name and UID) as its controller, and this session's token in its agent container.

This is `IsLiveScheduledAgentAsync`, used today for Git credentials. It will return the run's
identity (Job UID, pod UID, address) instead of a yes or no. Interactive and autonomous sessions
keep the exact pod name check. No new RBAC is needed.

The lease gets the columns `purpose` (`agent` or `sign_in`), `run_uid` and `agent_pod_uid`. Start,
status, dialog and stop act only on a lease with the caller's `run_uid`. The status callback
resolves the run in the same way and stops only that run's browser; if it cannot, it leaves the
work to the reconciler.

What this refuses:

- **another session's pod**: wrong labels, owner and token, even with a stolen token;
- **an older run**: its Job is no longer active, or its pod is being deleted;
- **a Job made by hand** from the CronJob: the controller does not list it as active.

The active list is written by the controller just after it creates the Job. The backend therefore
checks again for up to ten seconds before it refuses.

Rejected: a token per run. The template is fixed, so a run's token would have to be handed out by
an endpoint that needs this same check first. Also rejected: trusting the labels plus the token,
because neither says which run is asking.

## 2. Lifetime

`concurrencyPolicy: Forbid` stays, so runs of one session do not overlap. A lost node can still
leave an old pod behind, and the binding above covers that case. One browser per session keeps the
pod name, the lock and the cookie object as they are.

| Event | What ends the browser |
|---|---|
| Run succeeds or fails | the status callback, as today, for its own lease |
| Run is killed without a callback | the reconciler: the lease's Job is no longer active |
| Next run starts first | `EnsureAsync` replaces a lease with another `run_uid` |
| Routine deleted | the existing delete path |
| Project move that stops a run | `EndActiveRunsAsync` also stops the browser |
| Backend restarts | nothing is lost: the lease is in the database and the reconciler continues |
| Backend stays down | `activeDeadlineSeconds` on the browser pod: the time left to the Job's six-hour limit |

For scheduled sessions the reconciler asks for the run, not the session status, and it looks once a
minute instead of every five. If the API server does not answer, it changes nothing. The delete
waits up to 55 seconds for the old pod. If that pod is still there afterwards, the new start fails
and can be repeated; two browsers never run side by side.

Rejected: one browser per run with its own name. It allows two writers of one cookie object and
needs a merge rule, for an overlap that Forbid excludes. Also rejected: owner references from the
browser to the Job. Finished Jobs are kept for the history, so nothing would be collected at the
end of a run.

## 3. Cookies and the first sign-in

The key stays `sessions/{owner-hash}/{sessionId}/browser-cookies.json`. It already survives the end
of a browser. With one browser per session there is one writer, and a lease that is gone gets no new
upload address. An upload already under way when a node is lost can still land late; the next
checkpoint replaces it.

**A failed restore must not erase a login.** Only "not found" counts as an empty jar. After any other
failure the supervisor retries, then runs without checkpoints. This is a fix for every session and
ships on its own (part A). Part B adds `cookies: "unavailable"` to the answer of `browser_start`, so
that a run can name the reason.

**Limits to state in the documentation.** Only cookies are kept. A site that stores its login in
local storage asks again on every run, and so does one that ends sessions early or binds them to an
address. Without object storage nothing is kept, and the sign-in browser is not offered.

**Signing in.** Between runs a routine has no agent, so nobody can ask for a browser. The routine
gets *Sign in to websites*:

- The owner opens a browser with `purpose = sign_in`. It has no CDP and no preview policies, so no
  agent pod can reach it.
- Only the owner can see or control it, not even viewers of a share. A code or a mailbox may be on
  the screen.
- *Done* stops it, which saves the cookies. The page says "Saved" only once the stored object is
  newer than the start.
- It closes after 15 minutes. While a run has the browser, the button is disabled with that reason.
- A run that starts meanwhile gets `browser_sign_in_open` and is told to try again after a minute.
  The page shows the next run's time, so the person knows what waits.
- *Forget sign-ins* deletes the cookie object.

Rejected: signing in during the first run (the person must be there at 07:00, and a run does not
wait); copying cookies from another session (it moves logins the person did not choose); taking the
browser from the person when a run starts (it breaks the sign-in and then the run).

A routine that changes its owner starts without cookies, and the new owner signs in again.

## 4. Nobody is watching

The pod gets `AGENTHUB_BROWSER_UNATTENDED=1`. The browser server and the capability prompt then stop
saying that a person watches, and say instead: nobody can help, do not try to solve a captcha or
guess a code, do not repeat a password that was refused, call `browser_blocked`.

`browser_blocked` takes a `reason` (`sign_in`, `second_factor`, `captcha`, `dialog`, `other`) and
stops the browser. Later browser calls in the run answer `run_blocked`. The agent can still write
up what it has. When it exits, the session agent ends the run as Failed with a sentence of ours,
for example "The website example.com asked for a second factor, and nobody was there to enter it."
The CLI itself exits with 0 here, so the session agent sets the exit code. The reason then travels
like that of a stalled turn, by status callback and termination message, which the session list and
chat already show. The host comes from the page's address, not
from the agent. The tool belongs to the self-service built-ins, because it only gives something up.

| Situation | What happens |
|---|---|
| JavaScript dialog | The agent reads and answers it with `browser_dialog`, as today. If it should not decide, `browser_blocked`. |
| HTTP sign-in window | Navigation ends after 30 seconds with `browser_action_timeout`. |
| Second factor, captcha, expired login | The agent has to recognise it. The hub cannot do so reliably. |
| Browser does not start | `browser_start` fails with its known code after at most 90 seconds. |
| Agent never reports | The Job's six-hour limit. The stalled-turn limit covers Codex only. |

So the clear reason depends on the agent calling the tool; the end of the run does not. Asking a
person and waiting for the answer is the second step and not part of this change.

Rejected: detecting captchas by known frames or texts (it breaks with every site change and marks
harmless pages); ending the run at once from the hub (the agent's partial result would be lost).

## 5. Security

The new risk is a combination: pages nobody has checked, stored logins, automatic approval and no
witness. A page can try to instruct the agent, and nobody sees it happen.

- **A switch per routine**, `browser`, off by default in the API and for every existing routine. It
  changes `AGENTHUB_BROWSER_ENABLED` in the CronJob template from the next run on, by the same
  pinned patch as the task.
- **An instance switch**, `browser.scheduled.enabled`, default true. `EnsureAsync` checks it, so
  turning it off also stops runs whose template still has the browser. An administrator may well
  accept attended browsers and refuse unattended ones.
- **Allow list and auto-approve** stay as they are. Browser tools remain outside the self-service
  set. With auto-approve off and no browser entry in the list, calls would wait for an answer nobody
  gives, so the form says that when the switch is on. The MCP sharing policy still blocks first.
- **Sharing.** A run's live picture follows the session's shares: viewers watch, collaborators can
  also control. That is the rule for every other session, and a person who joins may solve a
  captcha. The form says that people with access see the signed-in pages.
- **Network.** The same policies, built for the run's pod address. When a pod is gone its address
  can be reused; the one-minute reconciler keeps that time short, and default-deny egress still
  keeps other sessions away from port 9222.
- **Resources.** The same requests and limits. A routine reserves nothing until its agent starts the
  browser. Many routines at 08:00 can exceed the cluster; the run then fails with `unschedulable`.

Rejected: a cap on unattended browsers. It needs a queue inside runs that already hold a pod; a
namespace quota does the job. Also rejected: a list of allowed hosts. Network policies know no host
names, and a check in the tool would not bind redirects or scripts. It would look like a guarantee.

## 6. Web app and documentation

- **New task, As a routine:** the sentence "A routine has no browser…" becomes the switch *Let this
  routine use the browser*, with "It works without you. If a site asks for a code or a captcha, the
  run stops and tells you." Examples that need a browser are offered again and turn it on.
- **Routine page:** the switch and the live browser pane during a run, which already follows the
  lease. Part C adds *Sign in to websites* and *Forget sign-ins*.
- **Getting-started guide:** its "no browser" sentence goes; the weekly comparison turns the switch on.
- **Off or not possible:** if the administrator turned it off, or the agent's runtime does not
  report the browser as a capability, the switch is disabled with that reason. The form keeps no
  list of agents of its own, because runtimes gain the browser at different times.
- **API and MCP:** `browser` on create and update, scheduled sessions only.
- **Docs:** `browser-security.md`, `session-schedule.md`, `design/ui-redesign.md`, README, Helm values
  and the website.

Existing routines keep the image in their template. An older image works, but has no
`browser_blocked`; the existing outdated-image notice covers this.

## Building and proving it

Three pull requests:

- **A: cookie restore.** A failed restore no longer erases the stored cookies. Useful today, for
  every session.
- **B: the browser in runs.** Run identity and lease, lifetime, `browser_blocked`, both switches, web
  app and docs. Without C, a run can use pages that need no sign-in, a login the agent types from a
  session secret, and a login a person makes in the live view during a run, which the cookies then
  carry on.
- **C: sign-in browser.** *Sign in to websites* and *Forget sign-ins*.

Each step is proven before the next, without a real cluster:

- identity against a local API server: foreign pod, older run, hand-made Job, reused address;
- lifetime with a real CronJob controller and the real lease store: a killed run, a backend stopped
  in the middle, a late callback after the next start;
- cookies with the real browser image and object storage: two runs in a row, storage failing during
  the restore;
- `browser_blocked` with the pinned agent CLIs against a page that asks for a code;
- the sign-in browser with two accounts: the share must not see it.

## Decided

1. The switch per routine is off by default.
2. The sign-in browser is built, as part C.
3. A routine that changes its owner does not keep its cookies.
4. The app has no "run now" for a routine. A Job made by hand gets no browser; a future "run now"
   has to register its Job as a current run.
