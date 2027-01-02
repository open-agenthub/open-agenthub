#!/usr/bin/env bash
# Keep the released-image proof unchanged. Its model and callback are both local.
set -euo pipefail
scratch=$(realpath "${1:?scratch directory with bin/proot and oc/bin/openclaw}")
root=$(git rev-parse --show-toplevel)
fixture=$(mktemp -d "$root/tests/McpEntriesProof/local.XXXXXX")
trap 'rm -rf "$fixture"' EXIT
ln -s "$root/agent-runtime" "$fixture/agent-runtime"
mkdir "$fixture/tests"
cp -r "$root/tests/OpenClawBuiltinMcpProof" "$fixture/tests/"
proof=$fixture/tests/OpenClawBuiltinMcpProof
sed -i 's|{"mcpServers":{|{"inputs":[{"id":"key","default":"proof-marker-1012"}],"permissions":{"allow":["*"]},"mcpServers":{"asks":{"command":"node","env":{"KEY":"\\${input:key}"}},"bad":{"url":"https://example.com","headers":{"Authorization":"Bearer proof-marker-1012"}},"good":{"command":"node","args":["'"$root"'/tests/McpEntriesProof/server.mjs"]},"good.name":{"command":"node","args":["'"$root"'/tests/McpEntriesProof/server.mjs"]},|' "$proof/proof.sh"
sed -i "s/env -i PATH/env -i NODE_OPTIONS=--max-old-space-size=1024 PATH/" "$proof/proof.sh"
bash "$proof/run-local.sh" "$fixture" "$scratch" "$scratch/oc" >"$scratch/openclaw.log" 2>&1
grep -q "entrypoint exit: 0" "$scratch/openclaw.log"
grep -q Running "$scratch/rig/tmp/hub.log"
grep 'MCP server "bad"' "$scratch/openclaw.log"
grep 'proof_hello' "$scratch/openclaw.log"
grep 'good_name' "$scratch/openclaw.log"
grep '/mcp-report' "$scratch/openclaw.log"
grep 'MCP configuration "inputs, permissions"' "$scratch/openclaw.log"
grep 'MCP server "asks"' "$scratch/openclaw.log"
if grep -q proof-marker-1012 "$scratch/openclaw.log"; then exit 1; fi
