#!/usr/bin/env bash
# Applies the branch's OpenClaw dependency pins to the PUBLISHED openclaw runtime image and scans
# before and after, without docker or root: crane exports the image filesystem, proot -0 runs the
# Dockerfile's pin steps inside it, trivy scans the directory. Then it runs the patched CLI.
#
#   prove.sh <checkout> <work dir> [image tag]     tools from $TOOLS: trivy, crane, proot
set -euo pipefail
SRC="$(cd "${1:?checkout}" && pwd)"; W="${2:?work dir}"; TAG="${3:-main}"
T="${TOOLS:-$HOME/tools}"
IMAGE="ghcr.io/open-agenthub/open-agenthub/agent-runtime-openclaw:$TAG"
R="$W/rootfs"; PKG=/usr/local/lib/node_modules/openclaw
mkdir -p "$R"
[ -z "$(ls -A "$R")" ] || { echo "$R is not empty; pick another work dir" >&2; exit 1; }
echo "image: $IMAGE @ $("$T/crane" digest "$IMAGE")"
"$T/crane" export --platform linux/amd64 "$IMAGE" - | tar x -C "$R" 2>/dev/null || true

scan() {
  "$T/trivy" rootfs -q --scanners vuln --severity CRITICAL,HIGH --ignore-unfixed -f json -o "$W/$1.json" "$R"
  "$T/trivy" rootfs -q --scanners vuln -f json -o "$W/$1-openclaw-all.json" "$R$PKG"
  node -e '
const count = (f) => { const c = {}; for (const r of require(f).Results || [])
  for (const v of r.Vulnerabilities || []) c[v.Severity] = (c[v.Severity] || 0) + 1; return JSON.stringify(c); };
console.log(process.argv[1], "image CRITICAL/HIGH:", count(process.argv[2]), "openclaw tree, all:", count(process.argv[3]));
' "$1" "$W/$1.json" "$W/$1-openclaw-all.json"
}

scan before
node "$SRC/tests/OpenClawDependencyPinsProof/reader.mjs" "$R$PKG" >"$W/reader-before"
mkdir -p "$R/tmp/openclaw-pins"
cp "$SRC/agent-runtime/openclaw/dependency-pins.json" "$SRC/agent-runtime/openclaw/pin-dependencies.js" "$R/tmp/openclaw-pins/"
# The same three steps as agent-runtime/openclaw/Dockerfile.
cat > "$R/tmp/openclaw-pins/apply.sh" <<STEPS
set -e
node /tmp/openclaw-pins/pin-dependencies.js apply $PKG /tmp/openclaw-pins/dependency-pins.json
cd $PKG && npm install --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
node /tmp/openclaw-pins/pin-dependencies.js verify $PKG /tmp/openclaw-pins/dependency-pins.json
echo "pins verified"
STEPS
"$T/proot" -0 -r "$R" -b /etc/resolv.conf -w / /bin/sh /tmp/openclaw-pins/apply.sh
scan after
node "$SRC/tests/OpenClawDependencyPinsProof/reader.mjs" "$R$PKG" >"$W/reader-after"
cmp "$W/reader-before" "$W/reader-after"

echo "== patched CLI: version, backup create --verify, archive extraction, SDK streamable HTTP"
H="$W/home"; mkdir -p "$H/.openclaw/workspace" "$H/out" "$W/extract-ok" "$W/extract-link"
echo '{}' > "$H/.openclaw/openclaw.json"; echo note > "$H/.openclaw/workspace/note.md"
node "$R$PKG/openclaw.mjs" --version
HOME="$H" OPENCLAW_NO_AUTO_UPDATE=1 node "$R$PKG/openclaw.mjs" backup create --output "$H/out" --verify --json >"$W/backup.json"
echo "backup create --verify: ok ($(ls "$H/out"))"
(cd "$W" && npm pack -q tar@7.5.21 >/dev/null)
node "$SRC/tests/OpenClawDependencyPinsProof/extract-proof.mjs" "$R$PKG" "$W/tar-7.5.21.tgz" "$W/extract-ok"
mkdir -p "$W/link/package"; echo '{"name":"x","version":"1.0.0"}' > "$W/link/package/package.json"
ln -sf /etc/passwd "$W/link/package/link"; tar czf "$W/link.tgz" -C "$W/link" package
node "$SRC/tests/OpenClawDependencyPinsProof/extract-proof.mjs" "$R$PKG" "$W/link.tgz" "$W/extract-link"
node "$SRC/tests/OpenClawDependencyPinsProof/sdk-http-proof.mjs" "$R$PKG"
echo "MCP wiring: tests/OpenClawBuiltinMcpProof/run-local.sh <checkout> <scratch> $R/usr/local"
