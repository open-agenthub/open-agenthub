# Browser start lock scope

The per-session local gate and database advisory lock cover lease lookup, pod creation or
adoption, and startup finalization. They do not cover readiness reads or polling delays. Holding
both until readiness occupied a lock-pool connection for up to 90 seconds and prevented Stop
from interrupting startup. Increasing the pool would postpone exhaustion and increase database
connection pressure; it would not fix that ordering.

Two starts on different replicas serialize creation. The second adopts the same Pending lease
and waits independently. Both can publish the same Running generation; only one pod is created.
A readiness snapshot is advisory until finalization reacquires the lock and checks the lease.

Stop takes the same locks, marks the lease Stopping, deletes the pod and policies, then removes
the lease. A readiness waiter sees a missing, stopping, failed or different generation and returns
`Browser start was stopped or superseded by another start.` It never recreates the stopped pod.
A stale readiness response cannot mark the replacement Running or delete it: all finalization
checks the generation while locked. Cancellation cleanup checks the generation too, and skips
an already Running lease so cancelling one waiter cannot tear down another waiter's success.

A start arriving during Stop waits for that critical section to finish, then creates a fresh
lease and pod. Stop deliberately retains its lock through deletion: releasing it earlier would
allow session-named deletion to race with creation of a replacement. Slow pod creation and stop
cleanup can still occupy lock connections; the startup readiness timeout no longer does.

Rejected alternatives were keeping the local gate through readiness (Stop on that replica would
still block), and merely releasing the advisory lock without generation checks (an old timeout
or cancelled waiter could delete a new pod by its stable session name). A readiness result is
valid at the finalization lock boundary; a subsequent Stop can still stop that browser normally.

The regression proof uses the real lease store and advisory lock against a running database,
with a delayed cluster API, multiple service instances, 24 sessions and a lock pool of two.
It also holds an old readiness response across Stop and replacement creation.

## Sharing a browser lock connection (#919)

On two hubs sharing PostgreSQL, nine Pending pods held no browser locks. Delaying nine pod
creation requests on one hub for 22 seconds occupied all nine lock connections there. Pause,
resume and the provider login lock timed out after 15 seconds. The other hub stayed responsive.

Browser operations now share one dedicated connection per replica. They retain the same
PostgreSQL keys as earlier hubs and the file registry. A separate connection keeps browser
operations independent of session lifecycle locks and their owner handover gate. A blocking
lock request on that connection would prevent unrelated holders from releasing their locks.
Instead a waiter tries again every 50 ms for up to 30 seconds. A stop reserves the next turn
for that session while waiting. Other callers release the turn after each attempt. There is
no FIFO guarantee among them.

A lost connection releases all its locks together. An in-flight creation can still finish.
Another replica can adopt the Pending lease. The cluster permits only one pod with the fixed
session name, and a conflict is accepted only for the expected lease. A failed creation deletes by name
only while it still holds the original lock and its lease remains Pending. The creator never
reacquires a lost lock. Another replica may already be waiting on that same Pending lease. Readiness still checks the generation on
finalization. The connection budget is in [Postgres connections](postgres-connections.md).

If the hub cannot confirm ownership after a failed or cancelled creation, it skips cleanup
and reports the original error. `BrowserReconcileService.ReconcileAsync` runs at startup and
every five minutes. It handles a missing pod on the next pass and promotes a ready pod for
a live session regardless of age. For an unready pod the sweep reads the current generation,
phase and `updated_at` under the lock. After the readiness timeout plus five minutes of
grace, the next successful pass deletes the pod and records a failed start. At the default
90 seconds, that normally means 6½ to 11½ minutes after the latest start. A scheduled pod
that cannot be removed stays in Stopping for the run sweep to retry.

Creation sets both timestamps. Adopting a Pending lease refreshes only `updated_at` because
the new waiter gets a full readiness timeout. The other writers switch the phase to Running,
Failed or Stopping. Status polls and heartbeats do not extend the wait. During a rolling
update an older hub can still adopt without refreshing the timestamp. Replacing an old lease
instead would discard a potentially ready browser and could delay startup while the cluster
releases the old pod name.
