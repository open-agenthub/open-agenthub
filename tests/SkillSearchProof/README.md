# How long a skill search takes

The real backend over HTTP with PostgreSQL only, no cluster and no object storage
(docs/skill-search.md). Run it with the version before and the new one on the same database:

```sh
export PSQL="psql -h 127.0.0.1 -p 5432 -U postgres -d proof"   # an empty UTF-8 database
SEED=3000 node tests/SkillSearchProof/measure.mjs <old>/AgentHub.Api.dll "Host=127.0.0.1;Username=postgres;Database=proof" /tmp/proof
node tests/SkillSearchProof/measure.mjs <new>/AgentHub.Api.dll "Host=127.0.0.1;Username=postgres;Database=proof" /tmp/proof
```

`SEED` adds skills with about 3,200 characters of made-up words each. Both runs print the time until the
backend is ready, the time of each search and of a save, and a digest of every answer: the digests must
be equal. The new version also prints how long the background task takes and the searches meanwhile.
Run the second line twice to see that a later start has nothing left to do.

With a database user who may not create triggers the second line must start, print "no column" and give
the same digests.
