# Two sessions sharing a skill

Use an empty disposable PostgreSQL database. Set ConnectionStrings__Postgres to
its connection string. From the repository root run `dotnet run --project tests/SkillSyncProof`
and in another shell run `node tests/SkillSyncProof/drive.mjs`. Stop the host afterwards.

The loopback host uses the real library controller and stores with two fixed session
identities, no licence and database content storage. Each runtime has a private home.
Set RUNTIME_A to the agent-runtime directory from the base revision to exercise
an older client. To reproduce the original failure, copy this proof directory to
the base revision and run both commands there.

Run `node tests/SkillSyncProof/race.mjs` to race two imports from v1 and
check both the winning body and helper. For real storage use a disposable
local bucket with S3__ServiceUrl, S3__Bucket, S3__Region, S3__AccessKey
and S3__SecretKey set for the host. A rejected staged write should produce
deletes for its own keys. Without these settings the backend uses PostgreSQL.

For a cross-replica race launch another instance of the same host with
`PROOF_PORT=18177` and the same database and bucket, then run
`SECOND_PORT=18177 node tests/SkillSyncProof/race.mjs`.
To test a new runtime against an older hub, start the base host with an
empty database and run the current driver with `OLD_HUB=1`.

For the delete race run the host with `DELETE_RACE=1` and the local bucket.
It waits for the delete to block behind an uncommitted save, then checks the
database and both sets of object keys. It exits after the check.

For a rollback check, run the base revision host on port 18176 and the new
host on port 18177 against the same disposable database and bucket. Use
`node tests/SkillSyncProof/rollback.mjs` to save three versions on the new
hub and read the bodies and helpers on the older one.

Run `node tests/SkillSyncProof/stale.mjs` to compare known stale, untracked
and legacy requests. The last case deliberately saves previously unseen text
without a base to document what a legacy client cannot distinguish.

Run the copy checks on the new host after the race or on a fresh database.

```sh
for mode in external helper local refresh; do
  COPY_CASE=$mode node tests/SkillSyncProof/drive.mjs || exit 1
done
```

These cover proxy restart, a nested helper after a comparison, automatic
refresh of an untouched session folder and safe reuse of an external
directory. Set RUNTIME_A to the earlier runtime tree to reproduce failures.
