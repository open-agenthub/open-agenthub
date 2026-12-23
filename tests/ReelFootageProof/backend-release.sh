#!/bin/bash
# Restarts the rig backend (tests/ComposerStopProof/rig.sh, run from a v1.37.1 checkout) so the app
# shows the release's version label instead of "dev": a local build bakes in "dev", and
# AGENTHUB_VERSION is the operator override the backend reads (AppVersion.cs). Without it every
# frame carries "Open AgentHub dev" in the sidebar footer.
# Usage: backend-release.sh <pod-ip> <checkout of the tag> <version>   e.g. 10.42.1.76 ../oa-wt-v1371 1.37.1
set -euo pipefail
IP=${1:?pod ip}; WT=$(cd "${2:?checkout}" && pwd); VERSION=${3:?version}
RIG=$HOME/rig; RUN=$RIG/run
export PATH=$HOME/.dotnet:$PATH DOTNET_ROOT=$HOME/.dotnet DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1
# No pkill in the pod; match the executable, not a cmdline pattern this shell also contains.
for p in /proc/[0-9]*; do
  [ "$(readlink $p/exe 2>/dev/null)" = "$HOME/.dotnet/dotnet" ] && grep -q AgentHub.Api "$p/cmdline" 2>/dev/null && kill ${p#/proc/} || true
done
sleep 3
export SSL_CERT_FILE=$RIG/ux/bundle.crt RIG AGENTHUB_VERSION=$VERSION
export DataProtection__CertificatePem="$(cat $RIG/ux/dp.crt)" DataProtection__PrivateKeyPem="$(cat $RIG/ux/dp.key)"
cd $RIG/ux
nohup node $WT/tests/SessionResourcesProof/backend.mjs ${DLL:-$WT/backend/bin/Debug/net10.0/AgentHub.Api.dll} \
  "{\"AgentHub__AgentPort\":\"7699\",\"Oidc__Authority\":\"https://$IP:5173/__identity\",\"Oidc__ClientId\":\"agenthub\",\"Ee__Admins\":\"alice\",\"ConnectionStrings__Postgres\":\"Host=127.0.0.1;Port=54329;Username=postgres;Database=${DB:-agenthub686}\"}" \
  >$RUN/backend.log 2>&1 &
until curl -sf -o /dev/null http://127.0.0.1:8080/healthz; do sleep 2; done
curl -s http://127.0.0.1:8080/api/config | grep -o '"version":"[^"]*"'
