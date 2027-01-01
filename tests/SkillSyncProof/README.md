# Two sessions sharing a skill

Use an empty disposable PostgreSQL database. Set ConnectionStrings__Postgres to
its connection string. From the repository root run `dotnet run --project tests/SkillSyncProof`
and in another shell run `node tests/SkillSyncProof/drive.mjs`. Stop the host afterwards.

The loopback host uses the real library controller and stores with two fixed session
identities, no licence and database content storage. Each runtime has a private home.
Set RUNTIME_A to the agent-runtime directory from the base revision to exercise
an older client. To reproduce the original failure, copy this proof directory to
the base revision and run both commands there.
