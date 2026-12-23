#!/bin/bash
# Brings up the real-backend rig for the render-safety proof in a session pod (no root, no docker):
# Postgres, a real kube-apiserver, the branch's backend in OIDC mode against a local identity
# fixture, an HTTPS Vite origin for the session browser, and a pod-status stand-in. The live agent
# is started separately (live-agent.sh) because only one can listen on the agent port.
# Needs the library skills agenthub-real-main-ux-rig, rootless-kube-apiserver-admission-proof and
# touch-target-hit-test-proof under ~/.claude/skills.
# Usage: tests/RenderSafetyProof/rig.sh <pod-ip>
set -euo pipefail
IP=${1:?pod ip}
WT=$(cd "$(dirname "$0")/../.." && pwd)
RIG=$HOME/rig; RUN=$RIG/run; SK=$HOME/.claude/skills
mkdir -p $RIG/ux $RIG/s3 $RUN
export PATH=$HOME/.dotnet:$HOME/k8s:$PATH DOTNET_ROOT=$HOME/.dotnet DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1

[ -x $HOME/.dotnet/dotnet ] || curl -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- --channel 10.0 --install-dir $HOME/.dotnet >/dev/null
(cd $WT && dotnet build backend/AgentHub.Api.csproj -v q -nologo >$RIG/build.log 2>&1) &
BUILD=$!
[ -f $RIG/k8s/kubeconfig ] || bash $SK/rootless-kube-apiserver-admission-proof/scripts/start-rig.sh $RIG/k8s >$RIG/k8s.log 2>&1 &
K8S=$!

# Postgres 15, unpacked from debs (rootless-postgres-backend-tests).
S=$RIG/pg; B=$S/root/usr/lib/postgresql/15/bin
export LD_LIBRARY_PATH=$S/root/usr/lib/x86_64-linux-gnu:$S/root/lib/x86_64-linux-gnu
if [ ! -x $B/postgres ]; then
  mkdir -p $S/apt/lists/partial $S/apt/cache/archives/partial $S/debs $S/root
  O="-o Dir::State::Lists=$S/apt/lists -o Dir::Cache=$S/apt/cache -o Debug::NoLocking=1"
  apt-get $O update >/dev/null 2>&1
  (cd $S/debs && for p in postgresql-15 postgresql-client-15 libpq5 libllvm14 libxml2 libxslt1.1 libicu72 liblz4-1 libzstd1 libldap-2.5-0 libsasl2-2 \
    libgssapi-krb5-2 libkrb5-3 libk5crypto3 libkrb5support0 libkeyutils1 libedit2 libbsd0 libmd0 libz3-4 libuuid1 libsystemd0 libpam0g libssl3; do
    apt-get $O download $p >/dev/null 2>&1 || true; done && for f in *.deb; do dpkg -x $f $S/root; done)
fi
[ -d $S/data ] || $B/initdb -D $S/data -U postgres -A trust >/dev/null
$B/pg_ctl -D $S/data -l $S/log -o "-p 54329 -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c max_connections=1000" -w start >/dev/null || true
$B/createdb -h 127.0.0.1 -p 54329 -U postgres agenthub748 2>/dev/null || true

# Certificates: the UI origin (session browser ignores errors over CDP), the backend's data
# protection pair, and a trust bundle so the backend accepts the identity fixture's https metadata.
cd $RIG/ux
if [ ! -f ui.crt ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 30 -subj /CN=rig-ca 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout ui.key -out ui.csr -subj /CN=$IP 2>/dev/null
  printf "subjectAltName=IP:$IP,IP:127.0.0.1,DNS:localhost\n" > ext.cnf
  openssl x509 -req -in ui.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out ui.crt -days 30 -extfile ext.cnf 2>/dev/null
  openssl req -x509 -newkey rsa:2048 -nodes -keyout dp.key -out dp.crt -days 30 -subj /CN=dp 2>/dev/null
  cat /etc/ssl/certs/ca-certificates.crt ca.crt > bundle.crt
fi
# Nothing archives in this proof; backend.mjs only needs a key file to parse.
[ -f $RIG/s3/key.txt ] || printf "Key ID: x\nSecret key: y\n" > $RIG/s3/key.txt

cp -r $SK/agenthub-real-main-ux-rig/scripts/. $RUN/
cp $SK/touch-target-hit-test-proof/kubelet-lite.mjs $RUN/
sed -i "s|10\.42\.[0-9]*\.[0-9]*|$IP|g" $RUN/api.mjs
cat > $RUN/vite.config.mjs <<EOF
import frontend from '$WT/frontend/vite.config.js'
import fs from 'node:fs'
export default ({ mode }) => {
  const config = frontend({ mode })
  config.root = '$WT/frontend'
  config.server.host = '0.0.0.0'
  config.server.https = { key: fs.readFileSync('$RIG/ux/ui.key'), cert: fs.readFileSync('$RIG/ux/ui.crt') }
  config.server.proxy['/__identity'] = { target: 'http://127.0.0.1:8090', rewrite: path => path.replace(/^\/__identity/, '') }
  return config
}
EOF
cd $RUN
PROOF_ISSUER=https://$IP:5173/__identity UI=https://$IP:5173 nohup node identity.mjs >identity.log 2>&1 &
[ -d $WT/frontend/node_modules ] || (cd $WT/frontend && npm ci --no-audit --no-fund >/dev/null 2>&1)
(cd $WT/frontend && nohup npx vite --config $RUN/vite.config.mjs >$RUN/vite.log 2>&1 &)

wait $K8S || true; wait $BUILD
until $HOME/k8s/kubectl --kubeconfig $RIG/k8s/kubeconfig get ns default >/dev/null 2>&1; do sleep 2; done
K="$HOME/k8s/kubectl --kubeconfig $RIG/k8s/kubeconfig"
$K create ns agenthub-sessions 2>/dev/null || true
$K -n agenthub-sessions create sa agenthub-agent 2>/dev/null || true
mkdir -p $HOME/.kube && cp $RIG/k8s/kubeconfig $HOME/.kube/config
nohup node kubelet-lite.mjs >kubelet.log 2>&1 &

export SSL_CERT_FILE=$RIG/ux/bundle.crt RIG
export DataProtection__CertificatePem="$(cat $RIG/ux/dp.crt)" DataProtection__PrivateKeyPem="$(cat $RIG/ux/dp.key)"
(cd $RIG/ux && nohup node $WT/tests/SessionResourcesProof/backend.mjs $WT/backend/bin/Debug/net10.0/AgentHub.Api.dll \
  "{\"AgentHub__AgentPort\":\"7699\",\"Oidc__Authority\":\"https://$IP:5173/__identity\",\"Oidc__ClientId\":\"agenthub\",\"Ee__Admins\":\"alice\",\"ConnectionStrings__Postgres\":\"Host=127.0.0.1;Port=54329;Username=postgres;Database=agenthub748\"}" \
  >$RUN/backend.log 2>&1 &)
until curl -sf -o /dev/null http://127.0.0.1:8080/healthz; do sleep 2; done
echo "rig up: https://$IP:5173 (api: node $RUN/api.mjs alice GET /api/sessions)"
