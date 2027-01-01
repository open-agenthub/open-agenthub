# Background services: a failed or slow pass

The hub does much of its work in background services: updates of the runtime images, recovery after an outage,
sweeps, the chat connections. This file records what happens when one pass fails or one session does not answer (#930).

## A failed pass never ends the service

.NET stops the whole process when an exception leaves `BackgroundService.ExecuteAsync`. The services used to catch a
list of expected exceptions, and each list missed one. A database without a free lock connection during an automatic
runtime update ended every hub pod that was updating, for everybody.

Now there is one rule for the catch around a pass, `BackgroundPass.GoesOn`: log it, and go on with the next pass. Only
two things get past it: the hub's own shutdown, and lack of memory. Services that already caught every exception were
left as they are.

**A timeout is not a shutdown.** `HttpClient` throws `OperationCanceledException` for both. Some services took every
one of them for a shutdown and ended without a word. Telegram and Signal stopped answering until the next restart when the
cluster did not answer while the hub handled a message, and Slack also when Slack itself was slow to give out a new
connection. So ask the stopping token, not the type of the exception.

Rejected:
- **`BackgroundServiceExceptionBehavior.Ignore`.** The hub stays up, but the service is gone, and nothing shows it.
- **Longer lists of exceptions.** The next one missing stops the hub again.
- **A base class with the loop inside.** The services wait in different ways: a timer, a long poll, a queue, a watch.

## Several sessions at a time

The automatic runtime update and the recovery after an outage take session after session, and one session can take
minutes: the hub waits up to 260 seconds for a runtime to save. One runtime that did not answer held up all others,
and the next pass started with it again.

- Each replica works on four sessions at the same time (`SessionMaintenance.AtOnce`). Each still has its own lock, so two
  replicas never work on the same one. All session locks share one connection, so four need no more connections
  than one ([postgres-connections.md](postgres-connections.md)).
- A session whose update failed comes last in the next pass, and the one that took longest at the very end. Each replica
  remembers that only from one pass to the next. The recovery does not need it: its failed sessions wait longer
  after each attempt.

A pass still ends only when its last session is done. A session that was busy in this pass can therefore wait a few
minutes for the next one when a runtime does not answer, and five or more silent runtimes on one replica hold up the
rest again, until their time is over.

Rejected:
- **All at once.** After a release every session is outdated. Saving and restarting all of them in one minute is a load
  that storage and cluster never see otherwise.
- **A shorter wait for the save.** A long conversation needs the time; with less, exactly those sessions would stay on the old image.
- **A setting for the number.** Nobody has needed one; four was measured with 12 sessions on two replicas.
