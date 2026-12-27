#!/bin/bash
# Rootless object storage for the rig on 127.0.0.1:3910 with a disposable bucket: deleting a session
# really removes objects, and the backend refuses to forget the session when it cannot.
# Writes the key where tests/SessionResourcesProof/backend.mjs reads it; restart the backend after it.
set -euo pipefail
D=${1:?data directory}; mkdir -p "$D"; cd "$D"
[ -x garage ] || { curl -fsSL -o garage https://garagehq.deuxfleurs.fr/_releases/v2.1.0/x86_64-unknown-linux-musl/garage; chmod +x garage; }
cat > garage.toml <<C
metadata_dir = "$D/meta"
data_dir = "$D/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "127.0.0.1:3911"
rpc_public_addr = "127.0.0.1:3911"
rpc_secret = "$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
[s3_api]
s3_region = "local"
api_bind_addr = "127.0.0.1:3910"
root_domain = ".example.com"
[admin]
api_bind_addr = "127.0.0.1:3912"
C
nohup ./garage -c garage.toml server > garage.log 2>&1 &
g() { ./garage -c garage.toml "$@"; }
until g status >/dev/null 2>&1; do sleep .5; done
g layout assign -z local -c 1G "$(g node id -q | cut -d@ -f1)" >/dev/null && g layout apply --version 1 >/dev/null
g bucket create agenthub-proof >/dev/null
(umask 077; g key create proof > key.txt)
g bucket allow agenthub-proof --key proof --read --write >/dev/null
echo "storage up"
