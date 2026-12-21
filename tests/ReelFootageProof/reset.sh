#!/bin/bash
# Gives the next take a user the app has never seen: drops and recreates the rig's database,
# deletes every session object on the kube-apiserver (credentials live there as secrets, so
# dropping the database alone keeps them), and restarts the backend.
# Usage: reset.sh <pod-ip>   (rig from tests/OnboardingProof/README.md, database "reel")
set -euo pipefail
IP=${1:?pod ip}
WT=$(cd "$(dirname "$0")/../.." && pwd)
PG=$HOME/rig/pg; B=$PG/root/usr/lib/postgresql/15/bin
export LD_LIBRARY_PATH=$PG/root/usr/lib/x86_64-linux-gnu:$PG/root/lib/x86_64-linux-gnu
export PATH=$HOME/.dotnet:$PATH DOTNET_ROOT=$HOME/.dotnet DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1
# No pkill in the pod; match the executable, not a cmdline pattern this shell also contains.
for p in /proc/[0-9]*; do
  [ "$(readlink $p/exe 2>/dev/null)" = "$HOME/.dotnet/dotnet" ] && grep -q AgentHub.Api "$p/cmdline" 2>/dev/null && kill ${p#/proc/} || true
done
sleep 2
$HOME/k8s/kubectl --kubeconfig $HOME/rig/k8s/kubeconfig -n agenthub-sessions delete cronjobs,jobs,pods,secrets,services,configmaps --all --wait=false >/dev/null 2>&1 || true
$B/dropdb -h 127.0.0.1 -p 54329 -U postgres --if-exists reel
$B/createdb -h 127.0.0.1 -p 54329 -U postgres reel
cd $WT/tests/OnboardingProof
PG="Host=127.0.0.1;Port=54329;Username=postgres;Database=reel" UI=https://$IP:5173 nohup node backend.mjs $HOME/rig/be/AgentHub.Api.dll > $HOME/rig/run/backend.log 2>&1 &
until curl -sf -o /dev/null http://127.0.0.1:8080/healthz; do sleep 1; done
echo "fresh backend up"
