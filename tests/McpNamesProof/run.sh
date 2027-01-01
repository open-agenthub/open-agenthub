#!/usr/bin/env bash
# Disposable home, /tmp and secrets, so that no personal login or configuration is read.
set -euo pipefail
scratch=$(realpath "${1:?scratch directory with bin/proot and cli/bin}")
agent=${2:?claude, codex or opencode}
[[ $agent == claude || $agent == codex || $agent == opencode ]]
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(realpath "${3:-$here/../..}")
s=$(mktemp -d "$scratch/names-$agent.XXXXXX")
echo "$s"
mkdir -p "$s"/{home,tmp,work,secrets/mcp,etc,opt/session-agent}
cp -r "$root/agent-runtime"/{common,files,network,sessions,skills,browser,"$agent"} "$s/opt/session-agent/"
cp -r /opt/session-agent/node_modules "$s/opt/session-agent/"
cp "$here/server.mjs" "$s/opt/"
chmod +x "$s"/opt/session-agent/common/*.sh
git init -q "$s/work"
node -e 'console.log(JSON.stringify({ mcpServers: Object.fromEntries(["docs.example", "docs_example", "c/slash", "x-y", "x_y"].map(name =>
  [name, { command: process.execPath, args: ["/opt/server.mjs", name] }])) }))' >"$s/secrets/mcp/mcp.json"
mounts=("$scratch/bin/proot" -b "$s/opt:/opt" -b "$s/home:/home/agent" -b "$s/secrets:/secrets" -b "$s/tmp:/tmp"
  -b "$s/work:/workspace/demo" -b "$scratch/cli:/cli")
# The images write these at build time; they register the policy hooks.
case $agent in
  codex) mkdir "$s/etc/codex"; mounts+=(-b "$s/etc/codex:/etc/codex")
    "${mounts[@]}" node /opt/session-agent/codex/project-requirements.js \
      /opt/session-agent/codex/requirements.toml /etc/codex/requirements.toml /opt/session-agent/codex ;;
  opencode) mkdir "$s/etc/opencode"; mounts+=(-b "$s/etc/opencode:/etc/opencode")
    "${mounts[@]}" node /opt/session-agent/opencode/managed-config.js /etc/opencode/opencode.json /opt/session-agent/opencode ;;
esac
node "$here/hub.mjs" >"$s/hub.log" & hub=$!
node "$here/model.mjs" 18192 "$s/offered" & model=$!
trap 'kill "$hub" "$model" 2>/dev/null || true' EXIT
sleep 0.5; kill -0 "$hub" "$model"
timeout "${LIMIT:-120}" "${mounts[@]}" -w /workspace/demo env -i HOME=/home/agent PATH=/cli/bin:/usr/local/bin:/usr/bin:/bin TERM=xterm-256color \
  AGENTHUB_WORKDIR=/workspace/demo AGENTHUB_PORT=17681 AGENTHUB_MODE=autonomous AGENTHUB_AUTO_APPROVE=1 AGENTHUB_PROMPT=go \
  AGENTHUB_AUTH_MODE=customendpoint AGENTHUB_SESSION_ID=example AGENTHUB_HAS_MCP=1 \
  AGENTHUB_MODEL_ENDPOINT_URL=http://127.0.0.1:18192/v1 AGENTHUB_MODEL_NAME=local \
  AGENTHUB_CALLBACK_URL=http://127.0.0.1:18092/internal/sessions/example AGENTHUB_CALLBACK_TOKEN=fixture \
  TERMINATION_MESSAGE_PATH=/tmp/termination ENABLE_TOOL_SEARCH=false \
  bash "/opt/session-agent/$agent/entrypoint.sh" >"$s/runtime.log" 2>&1 </dev/null || echo "entrypoint ended with $?"
echo "offered:"; cat "$s/offered"
echo "ran:"; sort "$s/tmp/ran.log"
echo "asked:"; grep -o '"tool":"mcp[^"]*","decision":"[a-z]*"' "$s/hub.log" | sort -u
echo "notice:"; grep 'mcp-report' "$s/hub.log" || true
[[ $(wc -l <"$s/offered") == 5 && $(sort "$s/tmp/ran.log" | tr '\n' ' ') == 'c/slash docs_example x_y ' ]]
grep mcp-report "$s/hub.log" | grep renamed | grep -q docs_example-2
echo "PASS $agent"
