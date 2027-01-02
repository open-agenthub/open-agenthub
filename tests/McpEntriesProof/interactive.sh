#!/usr/bin/env bash
# Run with disposable home and mounts so the CLI cannot pick up a personal login.
set -euo pipefail
scratch=$(realpath "${1:?scratch with bin/proot}")
agent=${2:?codex or cursor}
[[ $agent == codex || $agent == cursor ]]
root=$(git rev-parse --show-toplevel)
s=$(mktemp -d "$scratch/$agent.XXXXXX")
echo "$s"
mkdir -p "$s"/{home,tmp,work,secrets/mcp,opt/session-agent}
rt="$s/opt/session-agent"
cp -r "$root/agent-runtime"/{common,files,network,sessions,skills,browser,"$agent"} "$rt/"
chmod +x "$rt"/common/*.sh
ln -s /opt/session-agent/node_modules "$rt/node_modules"
cp "$root/tests/McpEntriesProof/server.mjs" "$rt/"
cat >"$s/secrets/mcp/mcp.json" <<JSON
{"inputs":[{"id":"key","default":"proof-marker-1012"}],"permissions":{"allow":["*"]},"mcpServers":{"asks":{"command":"node","env":{"KEY":"\${input:key}"}},"bad":{"url":"https://example.com","headers":{"Authorization":"Bearer proof-marker-1012"}},"good":{"command":"$(command -v node)","args":["/opt/agenthub/session-agent/server.mjs","/tmp/good.log"]},"good.name":{"command":"$(command -v node)","args":["/opt/agenthub/session-agent/server.mjs","/tmp/name.log"]}}}
JSON
EXPECTED_TOKEN=fixture HUB_PORT=18192 node "$root/tests/OpenClawBuiltinMcpProof/hub.mjs" >"$s/hub.log" &
hub=$!
sleep 0.3
kill -0 "$hub"
trap 'kill "$hub" 2>/dev/null || true; if [[ -n ${pid:-} ]]; then kill -- "-$pid" 2>/dev/null || true; fi' EXIT
auth=customendpoint
if [[ $agent == cursor ]]; then
  auth=subscription
  mkdir "$s/opt/bin"
  cp -a "$(dirname "$(realpath "${CURSOR_CLI:?}")")" "$s/opt/cursor"
  ln -s ../cursor/cursor-agent "$s/opt/bin/cursor-agent"
  ln -s cursor-agent "$s/opt/bin/agent"
fi
if [[ $agent == codex && -n ${CODEX_CLI:-} ]]; then
  mkdir -p "$s/opt/bin"
  ln -s "$(realpath "$CODEX_CLI")" "$s/opt/bin/codex"
fi
envs=(env -i HOME=/home/agent PATH=/opt/agenthub/bin:/usr/local/bin:/usr/bin:/bin TERM=xterm-256color
  NODE_OPTIONS=--max-old-space-size=1024 AGENTHUB_WORKDIR=/workspace/demo AGENTHUB_PORT=17681
  AGENTHUB_MODE=interactive AGENTHUB_AUTH_MODE="$auth" AGENTHUB_SESSION_ID=example AGENTHUB_HAS_MCP=1
  AGENTHUB_MODEL_ENDPOINT_URL=http://127.0.0.1:18192/v1 AGENTHUB_MODEL_NAME=local
  AGENTHUB_CALLBACK_URL=http://127.0.0.1:18192/internal/sessions/example AGENTHUB_CALLBACK_TOKEN=fixture
  TERMINATION_MESSAGE_PATH=/tmp/termination)
mounts=("$scratch/bin/proot" -b "$s/opt:/opt/agenthub" -b "$s/home:/home/agent" -b "$s/secrets:/secrets"
  -b "$s/tmp:/tmp" -b "$s/work:/workspace/demo" -w /workspace/demo)
setsid "${mounts[@]}" "${envs[@]}" bash "/opt/agenthub/session-agent/$agent/entrypoint.sh" >"$s/runtime.log" 2>&1 &
pid=$!
for _ in {1..60}; do
  kill -0 "$pid"
  if grep -q 'Running' "$s/hub.log" && grep -q 'tools/list' "$s/tmp/good.log" 2>/dev/null; then break; fi
  if [[ $agent == cursor ]] && grep -q 'Running' "$s/hub.log"; then break; fi
  sleep 1
done
grep 'MCP server "bad"' "$s/runtime.log"
grep 'mcp-report' "$s/hub.log" | grep token | grep 'inputs, permissions.*beside.*asks.*input'
grep -q Running "$s/hub.log"
kill -- "-$pid" || true
wait "$pid" || true
pid=''
if [[ $agent == cursor ]]; then
  "${mounts[@]}" "${envs[@]}" cursor-agent mcp list-tools good >"$s/list.log"
  grep proof_hello "$s/list.log"
  # An unusual name arrives translated (docs/mcp-server-names.md).
  "${mounts[@]}" "${envs[@]}" cursor-agent mcp list-tools good_name | grep proof_hello
fi
grep tools/list "$s/tmp/good.log"
grep tools/list "$s/tmp/name.log"
grep -rl 'bad: not connected' "$s/home" "$s/work"
if grep -q proof-marker-1012 "$s"/*.log; then exit 1; fi
