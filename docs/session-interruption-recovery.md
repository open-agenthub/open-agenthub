# Sessions after a platform outage

A session that was running when its node, the kubelet or the whole cluster went down comes back by
itself: the backend notices the lost pod and starts the session again from its saved state, the same
way Resume does. If that does not work after a few attempts, the session is left **Paused**, not
Failed, with the reason and the usual one-click Resume. This file records how a lost pod is told
apart from a session that ended on its own, and the alternatives that were rejected (#621).

## The problem

Session pods run with `restartPolicy: Never` (`AgentPodSpecFactory`). After a node restart the pod
is gone or reports its agent container as terminated, and every session list read that as a
startup failure: the record was rewritten to `Failed` with "agent start: Error". Nothing brought the
session back, and it looked as if the session itself had broken.

## Telling a platform loss from the session's own end

The signal is the session's own report, not the pod's exit code:

- The session agent posts its end (`Succeeded` or `Failed`, a signal exit included since #535) to
  `/internal/sessions/{id}/status` **before** its process exits.
- A pause writes `Paused` to the record before the pod is deleted.
- On SIGTERM the agent uploads its state and exits **without** posting an end.

So a session whose record still says `Running` while its pod is missing, finished, failed or
`Unknown` was ended neither by its agent nor by its owner. The platform took the pod. The one
exception is an agent container that the OOM killer stopped. A new pod with the same memory limit
would run into the same wall, so that case is recorded as the session's failure and not
restarted. Its reason names the limit ("Ran out of memory (limit 2Gi)"), and at the hub's maximum it
says that instead of asking for a higher one. A pod the kubelet ended
for the node's sake (`Evicted` under node pressure, `Terminated`/`NodeShutdown` on a node shutdown)
is always a platform loss, even when its containers report OOMKilled. In that case the node ran
out of memory, not the session.

Rejected: **classifying by exit code or pod reason.** A graceful node shutdown sends SIGTERM, and the
agent then exits 0, so the pod looks `Succeeded`. A hard reboot gives exit code 255 or `Unknown`. An
agent's own failure can produce any code. No mapping from those values separates the two cases,
while the agent's report does.

Rejected: **`restartPolicy: OnFailure`/`Always`, or a Deployment per session.** The kubelet would
also restart an agent that ended on its own, which is the restart loop the issue rules out. A
container restart inside the same pod also does not survive the node: the pod is bound to the node
that is gone.

## The recovery pass

`SessionInterruptionRecoveryService` runs 20 s after the backend starts, then every 30 s. After a
whole-cluster restart, object storage and the API server's watch cache often come up after the
backend, and a restart that finds no saved conversation gives up instead of retrying.

1. It lists the candidates: sessions whose record says `Running` (not scheduled), plus those it is
   already restarting. It lists the agent pods once, from the watch cache. A healthy running session
   costs no lock and no further read.
2. For each candidate whose pod is not healthy, it takes the **same per-session advisory lock**
   that pause, resume, delete and runtime maintenance hold (`ISessionExpiryLock`, key space 1). If
   another replica holds the lock, or the owner is pressing Resume at that moment, the session is
   skipped. Under the lock the record and the pod are read again, the pod with a quorum read.
3. Restart: the attempt is recorded **first**, so a backend that dies in the middle of a restart
   still counts it. Then the dead pod is force-deleted (grace 0). A pod on a node that is gone
   never confirms a graceful deletion, and its name stays taken. After that the session goes
   through the ordinary resume path (`ResumeSessionCoreAsync`), which keeps every check Resume has:
   the agent is still allowed, the usage limit, the provider generation's archive, and the
   repository checkpoint. The idle countdown is not reset, because nobody asked for this start.
4. Backoff is 30 s, doubling to at most 10 min, for up to 5 attempts
   (`AgentHub:InterruptionRecovery:*`). A session counts as recovered once its agent has reported
   `Running` again and kept running for 10 min. Resetting at the first `Running` would let a node
   that keeps falling over restart the session forever.
5. Giving up leaves the session `Paused` with a reason. This happens after the last attempt, at
   once when the hub itself refuses the start (usage limit, agent no longer allowed, no saved
   conversation; not when the cluster refuses the pod, which counts as an attempt), and for a session last heard from more than 72 h ago. That last case is a record
   whose pod vanished long ago, for example removed by hand or lost with a rebuilt cluster, and it is
   not brought back unasked days later. A pause, a resume or the agent's own end clears the
   interruption.

Rejected: **columns on `sessions`.** Every edit writes the session row back whole
(`UpsertAsync`), and a recovery counter carried along in a stale copy would reset the backoff or
bring back a finished interruption. The table `session_interruptions` is written only by the
recovery, and it cascades on delete.

Rejected: **restarting without a saved conversation.** The pod's entrypoint then starts fresh and
later uploads that empty conversation over the old one. The pass checks for the archive and leaves
the session paused if there is none.

### Automatic runtime updates

An automatic runtime update stops a session nobody asked to stop. If its new pod is not created, or the hub
ends in between, nobody is there to click Resume. The update therefore enters the session here before it
leaves `Running`, and removes the entry once the new pod is requested. If that does not happen, the session
is started again with the same pauses and the same limit as after a lost pod, and the same end: `Paused`
with the reason. That includes a refusal by the cluster (400, 403, 422): it is usually a full quota, and that
passes. With `MaxAttempts` 0 nothing is started again, and the session ends as `Paused` with the reason at once. The update pass itself does not wait, so other sessions are updated meanwhile.

Rejected: **repeating the start within the update.** The pass takes one session after the other, so a busy
cluster would hold up all others, and the attempts would end with the process.

### Whoever acts on the session comes first

A pause, a resume, a delete and an owner handover end the recovery of the session. All but the handover hold the
session's lock, and the handover closes the gate in front of it, so a pass is either before or after them.

A pause or delete can also end in the middle, with its process. The record then says `Running` and the pod is gone,
which is what a platform loss looks like. Both therefore note what they are doing (`pausing`, `deleting`) before they
remove anything. A pass that finds such a note under the lock knows that nobody works on it any more:

- The pod is gone: the session becomes `Paused`, or "deletion pending". It is not started.
- The pod still runs: the session runs on. The note stays for five more minutes, because the API server may still
  carry out a removal it was asked for. A pod that goes in that time was stopped by its owner. After that the note is
  removed, and a later loss is a loss again. A resume removes it at once.

A handover moves every session without a pod that says `Running` or `Pending` as `Paused`, whether or not the
recovery has noticed the loss yet.

Rejected: **writing the final status before the pod goes.** A delete that fails early would leave a running
session marked as failed, and chat and messages would stop reaching it.

### What it leaves alone

- **Scheduled sessions.** Their runs are Jobs created by a CronJob (`concurrencyPolicy: Forbid`, no
  `startingDeadlineSeconds`). After an outage the CronJob controller starts **only the most recent
  missed run, once**. There is no burst, and the run is not repeated. A run whose pod the outage
  killed ends as a failed Job (`backoffLimit: 0`), and the next scheduled time runs normally.
- **A held provider switch** (#529, `provider_switch_pending`). The replacement worker finishes it or
  rolls it back.
- **The running-session limit.** It is not checked again: a session in recovery was already counted.
  Paused counts toward the limit just as Running does.

## Known limits

- If the session agent process itself crashes before it can post its end, that looks like a
  platform loss. The retry limit bounds it.
- If an agent ends while the backend cannot be reached, its end report is lost, and the agent is
  restarted with its conversation. The retry limit bounds that as well.
- The restart continues from the last state archive the pod uploaded before the outage (periodic
  archives plus the transcript tail in Postgres). Anything after the last upload is not in it.

## How it is proven

`tests/OutageRecoveryProof` kills a whole k3s node in the `install-smoke` workflow (dispatch input
`prove_outage_recovery`) and checks that the sessions come back.
The runner must keep `kernel.apparmor_restrict_unprivileged_unconfined=1`. The proof
waits for the replacement Postgres container to leave recovery, forces a checkpoint
and checks both backend replicas. Injecting the independent CLI failure by exact
host PID keeps the comparison with the old runtime possible.

## Why repair the runtime profile (#642)

The node applies its container profile at exec. On restricted kernels an unprivileged
transition can produce `cri-containerd.apparmor.d//&unconfined`. The old default
profile allowed signals to its plain name but missed this peer. In run 49978558988
the kernel denied SIGURG from Postgres and SIGTERM from dotnet and node. Waiting for
the backend longer cannot restore those wakeups.

The Linux quickstart selects k3s with a corrected containerd profile. The profile
names the stacked peer explicitly. This covers database workers, backend processes
and session CLIs without changing workload privileges. Existing clusters need a
node runtime update and a reload of the corrected policy before testing recovery.

Explicit RuntimeDefault would select the same broken policy. Localhost requires
operators to maintain and load a separate profile on every node. Unconfined drops
confinement, and relaxing the sysctl changes policy for unrelated workloads.
Sharing a PID namespace changes visibility without changing signal permissions.
An entrypoint exec cannot control independently launched probes or runtime execs,
and Postgres already execs its server. The first-start workaround in
[Postgres startup](postgres-startup.md) remains useful on older nodes.
