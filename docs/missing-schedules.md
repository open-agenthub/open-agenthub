# Routines without a schedule

A routine is a row in the database and a CronJob in the cluster. The CronJob can be missing: the hub ended between the two
steps, or somebody removed it. Such a routine looked like any other in the list and never ran (#1043).

## How the list learns of it

The session list already asks the cluster once for all CronJobs of the owner. A routine with the status "Scheduled" that is
not in that answer is a suspect, no more: the answer comes from the API server's cache and is filtered by the owner's label.

1. Routines the hub is working on are left out: a session lock is held, or a request for the CronJob may still be carried
   out (`starting_since`). One database query for all suspects. It looks at the lock and does not take it.
2. **One** more request lists the CronJobs of the remaining ids, without the owner's label and not from the cache. 50 ids fit
   in one request. What is not in this answer either is `missing`. An empty answer counts for exactly the ids it was asked
   for, also when all routines are missing.
3. The query of step 1 is repeated. A handover takes the CronJob away for a moment, and can have begun meanwhile.

For the owner's own list this costs nothing while every CronJob is there. `scheduleState` is `missing`, `unknown` (the second request failed) or
absent. The pages show `missing` only. If the first request fails, the whole list fails as before, and the page keeps the
last one with its notice. Nothing is stored: the next list says what is true then.

A suspended routine has its CronJob and is not missing. A routine that failed or is being deleted has another status.

People the routine is shared with by name see the same. Whoever holds a link does not. Their list did not need the cluster
before: with shared routines in it, it now costs one request answered from the API server's cache, and the second one
only for what is not in there.

**A silent cluster must not hold up a list.** Each request has five seconds. In the shared list the first one without an
answer makes all routines `unknown` and no second one is sent. In the direct check, chunks after the first one without an
answer are not sent either.

## Create schedule again

`POST /api/sessions/{id}/schedule`, for the owner. The hub takes the session's lock, reads the CronJob and creates it only if it
is absent. A second press, on another hub as well, finds the lock held or the CronJob there. The name comes from the session,
so the cluster refuses a second one even if a request from a hub that has ended is carried out late.

- **Today's rights apply.** The project, the agent, the usage limit, the account, tokens, secrets, repositories and MCP servers are
  checked like at a first start, and the template is built from what is stored now. Whoever lost a right since gets the
  reason, and no schedule is created. Starting with less instead was rejected: nobody would notice in a routine.
- **The record's project applies**, for everything. An interrupted move between projects is noted on the CronJob only, and is
  gone with it. The record names the target if the move got that far, otherwise the source. The new template is built from
  the record alone, so it is never a mix, and it is not suspended.
- **It is never suspended**, also if somebody had suspended the CronJob in the cluster before. The hub does not store that. The
  page does not mention it: the web app cannot pause a routine, and "starts right away" was read as a run starting now.
- **A refusal or no answer changes nothing.** The routine stays, with 422 and the reason, or 503 "not known yet". A missing login
  does not turn it into "Failed", as at a first start: it could not be given its schedule any more then.

### API sources that came with the task

They are stored after the routine, one by one. If the hub ended in between, the routine would silently run without some of them. The session's row
says whether any are outstanding (`api_sources_pending`, written with the row, with and without a key). Only `false` means
complete, however many entries exist. `true` refuses the button and asks for a new routine. Empty means that the
routine is from before this note; then the button works, and the page says that the sources should be checked. A repeated start does not write complete sources
again. Incomplete ones are noted as outstanding before they are replaced. A start without a key that the cluster refused
keeps its sources, because its routine stays too. The note is on the session and
not on the start's key, which is forgotten after a week.

## Rejected

- **One request per routine**: grows with the list, which every open tab asks for every few seconds.
- **A background check that stores the result**: one more state that can be wrong, and the notice would lag behind.
- **Creating it without being asked**: somebody may have removed it on purpose.
- **Reusing the failure reason**: it is stored text, a read would have to write it, and it says "Cannot start".
- **Trusting the first answer**: after a restart of the API server, or while a handover is unfinished, it lacks CronJobs that exist.
