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
