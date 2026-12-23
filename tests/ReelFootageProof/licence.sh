#!/bin/bash
# Local test licence for clip C (sharing needs Enterprise; without a licence it answers 402).
# Builds a THROWAWAY copy of the tagged checkout with only EnterpriseLicense.PublicKeyPem replaced by
# a local P-256 key, restarts the rig backend on that build, and activates a licence signed with the
# local key. Nothing is committed: the copy is a detached worktree under ~/rig and is removed after.
# Usage: licence.sh <pod-ip> <checkout of the tag> <version>
set -euo pipefail
IP=${1:?pod ip}; WT=$(cd "${2:?checkout}" && pwd); VERSION=${3:?version}; HERE=$(cd "$(dirname "$0")" && pwd)
L=$HOME/rig/lic; COPY=$L/src; mkdir -p $L
export PATH=$HOME/.dotnet:$PATH DOTNET_ROOT=$HOME/.dotnet DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1
[ -f $L/key.pem ] || openssl ecparam -name prime256v1 -genkey -noout 2>/dev/null | openssl pkcs8 -topk8 -nocrypt -out $L/key.pem
openssl ec -in $L/key.pem -pubout -out $L/pub.pem 2>/dev/null
REV=$(git -C $WT rev-parse HEAD)
[ -d $COPY ] || git -C $WT worktree add --detach $COPY $REV >/dev/null
# A regex replacement with a function: with a plain replacement string "\n" in the PEM became a
# real newline inside the C# literal and the build failed.
python3 - "$COPY/backend/Licensing/EnterpriseLicense.cs" "$L/pub.pem" <<'PY'
import re, sys
src, pub = open(sys.argv[1]).read(), open(sys.argv[2]).read().strip().split('\n')
lit = ' +\n        '.join('"' + line + '\\n"' for line in pub[:-1]) + ' +\n        "' + pub[-1] + '"'
out, n = re.subn(r'public const string PublicKeyPem =\s*\n(?:\s*"[^"]*"\s*\+?\s*\n?)+;', lambda m: 'public const string PublicKeyPem =\n        ' + lit + ';', src)
assert n == 1, 'PublicKeyPem not found'
open(sys.argv[1], 'w').write(out)
PY
(cd $COPY && dotnet build backend/AgentHub.Api.csproj -v q -nologo -o $L/be >$L/build.log 2>&1) || { tail -20 $L/build.log; exit 1; }
DLL=$L/be/AgentHub.Api.dll $HERE/backend-release.sh $IP $WT $VERSION
node - $L/key.pem <<'JS' > $L/token.txt
const crypto = require('crypto'), fs = require('fs')
const b = s => Buffer.from(s).toString('base64url')
const head = b(JSON.stringify({ alg: 'ES256', typ: 'JWT' }))
const claims = b(JSON.stringify({ lid: crypto.randomUUID(), org: 'Local test licence', email: 'reel@example.com', seats: 10, plan: 'subscription', validUntil: new Date(Date.now() + 7 * 864e5).toISOString() }))
const sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), { key: fs.readFileSync(process.argv[2], 'utf8'), dsaEncoding: 'ieee-p1363' })
process.stdout.write(`${head}.${claims}.${b(sig)}`)
JS
cd $HOME/rig/run && node api.mjs alice POST /api/admin/license "{\"token\":\"$(cat $L/token.txt)\"}"
