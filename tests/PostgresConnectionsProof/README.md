# Postgres connections per replica (#377)

`measure.sh` builds the backend of a checkout, starts the real `AgentHub.Api.dll` against a new
database, and counts that database's rows in `pg_stat_activity`. It counts after startup, at the
peak of 2000 requests with 64 in flight over seven DB-backed endpoints, and after the burst.

```bash
./measure.sh <checkout> "Host=127.0.0.1;Port=54329;Username=postgres" [label]
Postgres__MaxPoolSize=5 ./measure.sh <checkout> "<connection string>" max5
```

It needs dotnet 10, `psql` and `curl` on PATH, and a Postgres user that can create databases. The
skill `rootless-postgres-backend-tests` shows how to run one without root. To compare, run it once
against a detached `origin/main` worktree and once against the branch. The results are in
`docs/postgres-connections.md`.

## Backend suite on a dedicated test server (#1199)

Set the usual test connection string and point psql at the same disposable server with
PGHOST, PGPORT, PGUSER and PGDATABASE. Run from the repository root:

```sh
tests/PostgresConnectionsProof/guard.sh dotnet test tests/AgentHub.Api.Tests -c Release -- xunit.maxParallelThreads=3
```

This samples all client connections once a second, excluding the observer. Short bursts
can fall between samples. The workflow warns above 375 of 500 and keeps the test exit
status. A failed sample also warns because a full server can refuse the observer.

Each test schema changes the connection string, so later tests cannot reuse its pool.
Fixtures that need no pool disable it. The browser startup tests exercise the limits of
real pools and clear only their own at teardown. Clearing every pool would disrupt other
tests running alongside them. Raising the server limit would leave the accumulation in place.
