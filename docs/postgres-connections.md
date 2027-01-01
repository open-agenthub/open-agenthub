# Postgres connections per replica

Every store used to build its own `NpgsqlDataSource`, and every data source is a separate pool
with Npgsql's defaults (up to 100 connections, idle ones closed after 5 minutes). Each store
opens a connection to create its schema, so one backend process held 29 idle connections right
after startup. A burst of 2000 API requests left 78–83 connections open. With the chart's two
replicas, a rolling update and a test run, that is more than `max_connections=100` on many
managed Postgres plans, and it caused the repeated `53300: sorry, too many clients already` in CI
(#366, #367, #373). This file records how connections are shared now (#377).

## What a replica holds

| Connection | Count | Lifetime |
|---|---|---|
| Shared pool (`application_name=open-agenthub`), used by every store | up to `Postgres:MaxPoolSize` | closed after 5 minutes idle |
| Lock pool (`open-agenthub-locks`), held advisory locks | up to `Postgres:LockPoolSize` (9) | opened on demand, closed after 5 minutes idle |
| Session locks (`open-agenthub-session-locks`), unpooled | 1 for all of them | while a session lock is held, closed after 1 minute without one |
| Event bus `LISTEN` | 1 | process lifetime |
| Schema migration lock (#373), unpooled | 1 | startup only |

Measured with the real backend against Postgres 15 (`tests/PostgresConnectionsProof`):

| | after startup | peak under 2000 requests, 64 in flight | load time |
|---|---|---|---|
| before | 29 | 78–83 | 3.97 s |
| after, default (20) | 3 | 21–22 | 3.8–4.0 s |
| after, `Postgres:MaxPoolSize=5` | 3 | 6 | 3.98 s |

The ceiling per replica is `MaxPoolSize` (shared pool) + `LockPoolSize` (lock pool) + 1
(session locks) + 1 (`LISTEN`) + 1 (migration at startup), or 32 with the defaults. For the whole
install, multiply by `backend.replicas`, plus one surge pod while a rolling update runs: 64 with two
replicas, and briefly 96. Many managed Postgres plans allow only
`max_connections=100`, with a few of them reserved for the provider. On such a plan, lower
`backend.database.maxPoolSize` (say to 15) if anything else connects to the database as well,
and before you add a third replica. The pools
almost never reach their ceiling (about 20 at the load above), but the database has to allow for
it.

## Decisions

- **One pool per connection string, process-wide.** `PostgresDataSources.Shared(configuration)`
  keys the data source on the final connection string. The stores keep their `IConfiguration`
  constructors. The roughly 300 places in the tests that build a store by hand share one pool per test
  schema, as `new NpgsqlConnection(cs)` always did, so the suite's own connection count drops as
  well.
- **A second pool for advisory locks.** The browser, execution, provider-login and role-change locks
  keep a connection for as long as the lock is held. A waiter in `pg_advisory_lock` also keeps
  its connection while it waits. In a single bounded pool, enough requests waiting for one
  session's browser lock would take every connection. The holder could then not get a
  connection for the queries it has to run before it releases, and everything would stall until
  Npgsql's 15-second acquire timeout failed it. Lock waiters can only exhaust their own pool.
- **The lock pool is sized on its own: `Postgres:LockPoolSize`, default 9.** Browser
  creation and stop cleanup hold a connection; readiness polling does not. The in-process gate
  serializes critical sections per session and replica. Other users hold one briefly for token
  refresh, callbacks of an agent and role changes. The session locks have a connection of their own, see below.
  A request beyond the pool size waits up to the connection string's `Timeout` (15 seconds by
  default). This limit bounds simultaneous critical sections, rather than browsers waiting to
  become ready.
  - 9 keeps two replicas and a surge pod at 3 × (20 + 9 + 3) = 96, below a plan's 100. It was 10 until the
    session locks got a connection of their own (#914); the total stayed.
  - 5 would have brought that to 84, but would allow only five concurrent critical sections per replica.
  - A pool size or minimum in the connection string does not apply to this pool.
  - Measured in `PostgresDataSourcesTests.LockPool_AtCapacity_StarvesNeitherQueriesNorQueuedLocks`
    with a pool of 10: 10 locks held and 4 more queued, during 1000 queries with 64 in flight.

    | 3 runs each | burst | p50 | p99 | peak connections |
    |---|---|---|---|---|
    | 10 locks held, 4 queued | 307–330 ms | 17 ms | 35–59 ms | 20 shared, 10 lock |
    | no locks held | 292–300 ms | 17 ms | 27–29 ms | 20 shared |

    The queued locks were granted 4–11 ms after release. The burst got slower at the tail, but no
    query waited for a lock connection.
- **The browser lock protects creation and finalization, not readiness.** Lease check and
  pod create/adopt remain serialized across replicas. Readiness requests and their 250 ms delay
  use no lock connection. Before recording readiness or deleting a failed start, the waiter
  reacquires the lock and verifies its lease generation. See
  [browser-start-lock.md](browser-start-lock.md) for stop and replacement races.
- **Default 20, not Npgsql's 100.** 100 per pool alone is the whole of `max_connections` on a
  small managed plan. 20 stayed at the same throughput as before in the load above. Npgsql queues
  a request that finds the pool exhausted, so a burst over the limit waits instead of failing.
- **Precedence: `Postgres:MaxPoolSize`, then a `Maximum Pool Size` in the connection string, then
  20.** The chart always sets the first. A plain `ConnectionStrings__Postgres` deployment that
  already sizes its pool keeps its size.
- **The migration lock stays unpooled.** A pooled connection would keep the session-level lock
  after `Dispose` until the pool hands the connection out again
  ([startup-schema-migration.md](startup-schema-migration.md)).
- **Nobody disposes the shared data source.** The event bus used to dispose its own. The shared
  one belongs to the process. Other hosted services still run queries while the host shuts down,
  so disposing it from one owner would fail theirs.

## One connection for all session locks

Starting, pausing, updating, deleting and moving a session hold its lock (`ISessionExpiryLock`) from the
beginning to the end: a start until the cluster has answered, a pause or an update until the session is
saved, which can take minutes. With a connection of the lock pool for each, ten of them used it up. The
eleventh waited 15 seconds and failed with an empty error 500, and so did every pause of any other
session on that replica (#914). PostgreSQL allows any number of advisory locks on one connection, so all
session locks of a replica now share one (`SharedAdvisoryLocks`).

- **A table in the process decides first.** PostgreSQL gives a connection a lock it already holds once
  more. Two requests for one session in the same replica are kept apart by the table, two replicas by the
  database.
- **A full session write matches the current owner in the update itself.** Checking before the write would
  require holding the row across two statements. Only a refused write needs a second query to distinguish
  a change of owner from a project being deleted.
- **What has to exclude session locks must run on another connection**, for the same reason. The owner handover does:
  it closes its gate and reads `pg_locks` on a connection of the shared pool. On the shared lock
  connection only the shared side of the gate is used. No other code takes these locks (key space 1).
- **A request never waits in the database and never cancels a statement.** It uses `pg_try_advisory_lock`; whoever wants
  to wait asks again. Each statement ends within 5 seconds. A caller who gives up meanwhile
  gets the lock released afterwards: a statement cancelled half way would leave open whether the lock is held.
- **A connection in doubt is replaced, and the held locks are taken back.** While a lock is held, the connection is
  tried every 2 seconds. The new connection first ends the old one on the server. Over a dead network
  the server would keep it, and our own locks would look like another replica's.
- **Only the very same old connection is ended.** Process id and start time have to match, and the process has to hold a
  random marker lock of that connection. Id and start time are not enough behind a pooler, which gives the
  same server process to its next client.
- **If the server refuses to end it, its locks wait.** Some managed servers keep that right to themselves. The locks stay on
  the old connection until the server gives it up, and until then nobody gets them, on any replica. All other
  sessions go on with the new connection. The refusal is logged once.
- **An ended connection does not lead to a wrong "already in progress".** Measured with the lock taken 39,577 times while its
  connection was ended 9,720 times: no wrong refusal, and 30 times the plain "no database connection" answer. Not measured
  this way: a dead network and a server that refuses to end the old connection, where the lock can stay taken as described above.
- **A pooler has to keep sessions.** In transaction mode, consecutive statements reach different server
  processes, and no advisory lock held longer than a transaction works, these or the older ones.
- **A lock another replica got in between is lost.** That is logged with the session. Until its holder ends, nobody
  else in the process gets the lock.
- **Before a step that cannot be undone, the server is asked** (`EnsureKeptAsync`): before a pod is created or deleted,
  a browser stopped, storage or the row deleted, a stored archive overwritten, and before each round of a cleanup
  that takes minutes. Knowing of no loss is not enough: cut off from the database, a replica learns of none, while
  the server may have given the lock to the other one. The question waits for the connection like any
  request, up to 15 seconds. After that the action ends without the step.
  - A short outage costs waiting. A longer one leaves a running session running: a pause or update that was saving
    lets it take input again. A delete leaves the session, marked as "deletion pending" once its pod is gone. All can be repeated.
  - A resume that ends right before its pod stays at "starting" for a few minutes. The row is not set to failed at once,
    because it can be the other replica's start by then. The check for abandoned starts does it under the lock
    ([Session startup diagnostics](session-startup-failures.md)).
  - An update a person confirmed that ends after its pod is gone leaves the session paused. An automatic one is
    finished by the interruption recovery.
  - The answer is true for the moment it is given. If the connection breaks right after it, the step still runs. The fixed
    pod name and the pod's UID, see below, limit what that can do.
- **Waiting in line is short.** All session locks of a replica take turns on one connection. 200 at the same moment took 0.04 s
  next to the database, and 4 s with 20 ms to it. The limit of 15 s would need 75 ms.
- **No lock is taken back while an owner handover is running.** Taking back looks at the gate like taking a new
  lock does. If it is closed, all locks that would have come back count as lost, because it is not known here
  whose sessions move. Waiting for the gate instead would leave the holders working without a lock.
- **Not noticed: another replica that took the lock *and* released it within those seconds.** What still holds then:
  - No second pod. Its name is fixed (`session-<id>`), so the API server refuses one while the other exists.
  - A newer pod is not deleted by a pause or update that had been saving the old one. The delete names the UID of
    the saved pod, and the request is refused with "The running session changed during the save".
  - No start for a previous owner. The start marker (`ISessionStartMarker`) makes a handover wait.
  - No session of somebody else is deleted. A delete reads owner and callback token again right before storage and
    the row go, and the row goes only with the same two. A handover replaces both.
  - Not covered: a resume, delete or pause without a save removes the pod by name, as if it had been
    clicked after the other one. These take seconds, not minutes.
- **A replica that dies** frees all its locks at once, as before.
- **No connection free is a plain answer.** A request that gets no database connection is answered with 503 and
  `Retry-After` (`DatabaseBusy`). A statement that ran out of time stays an error 500: it may have
  been carried out, and "try again" would be wrong advice.

*Rejected: a larger lock pool.* 40 instead of 9 would allow 189 connections with two replicas and a surge
pod, and the forty-first operation would fail the same way. *Rejected: a limit on starts at the same time.*
It keeps a slow cluster from using up the pool, but ten sessions being saved do that as well. Starts that wait in
memory are also gone when their replica dies. *Rejected: a row with an expiry instead of a lock.* It needs no
connection, but a dead replica's sessions would stay locked until it runs out, and a replica that hangs would
not notice that its time is over.

## Rejected

- **`Maximum Pool Size` alone.** It caps each of the 29 pools, not their sum, and the idle
  connection after startup stays open in each one.
- **`Pooling=false`.** This brings an idle process to one connection, as in the startup tests of
  #373. It would also make every query pay a TCP and authentication handshake.
- **A lock pool as large as the shared pool.** An earlier revision of this change did that, which
  allowed 42 connections per replica and briefly 126 for two replicas and a surge pod. That is
  over a small plan's 100, and 20 simultaneous browser starts per replica is more than a team
  needs.
- **Registering `NpgsqlDataSource` in the container and injecting it.** This is cleaner for
  production, but it changes about 30 constructors and about 300 hand-built stores in the tests, for the
  same pool. It also adds a second constructor with one parameter, which the container reports as
  ambiguous.
- **An external pooler (PgBouncer) in the chart.** It would add another component to operate, and
  transaction pooling breaks the session-level advisory locks and `LISTEN` that the backend relies
  on. The same goes for a pooler an operator puts in front: the backend needs session pooling (or a
  direct connection), and Npgsql's `Multiplexing` has to stay off. The lock around session secret copies
  ([session-secrets.md](session-secrets.md)) checks that it is still held and refuses to go on otherwise.
