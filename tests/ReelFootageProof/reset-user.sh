#!/bin/bash
# Before a retake: stops the live agent and deletes the user's sessions, so the next take starts
# with an empty Home. Uses the rig's api.mjs (a real token from the identity fixture).
# Usage: reset-user.sh <user>
set -euo pipefail
U=${1:?user}; HERE=$(cd "$(dirname "$0")" && pwd); cd $HOME/rig/run
$HERE/stop-agent.sh >/dev/null
for id in $(MAX=100000 node api.mjs $U GET /api/sessions | sed 's/^200 //' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);for(const x of (j.items||j)) if(x.owner===process.argv[1]) console.log(x.id)})' $U); do
  node api.mjs $U DELETE /api/sessions/$id >/dev/null && echo "deleted $id"
done
# Deleting a session keeps its usage, so Home's "Top spend" listed the previous take's session by
# its id. The rig's own database only; the usage tables are the release's (v1.37.1) schema.
PG=$HOME/rig/pg
LD_LIBRARY_PATH=$PG/root/usr/lib/x86_64-linux-gnu:$PG/root/lib/x86_64-linux-gnu $PG/root/usr/lib/postgresql/15/bin/psql -h 127.0.0.1 -p 54329 -U postgres -d ${DB:-agenthub686} -q -v u="$U" <<'SQL'
delete from session_execution_usage where session_id in (select session_id from session_usage where owner = :'u');
delete from session_usage where owner = :'u';
delete from usage_monthly where owner = :'u';
-- The guide opens by itself only on a first visit (clip B starts there).
delete from user_onboarding where owner = :'u';
SQL
echo "usage cleared for $U"
