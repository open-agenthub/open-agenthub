#!/bin/bash
# Starts Clip A's live agent for one session: copies the tagged checkout's agent-runtime (the
# release's own server.js, driver, hooks and MCP servers) and runs live-reel.mjs with the CLI
# version that release pins. Stop it before starting another: one agent port (7699) serves every pod.
# Usage: live-reel.sh <checkout of the tag> <sessionId>   (CLI_BIN defaults to ~/cli/bin)
set -euo pipefail
WT=$(cd "${1:?checkout}" && pwd); ID=${2:?session id}; HERE=$(cd "$(dirname "$0")" && pwd)
RUN=$HOME/rig/run
cd $RUN
rm -rf sa && mkdir sa && tar c --exclude=node_modules -C $WT agent-runtime | tar x -C sa
ln -sfn /opt/session-agent/node_modules sa/agent-runtime/node_modules
# The pod's own session agent uses these paths; the copy must not touch them.
sed -i "s|/tmp/state.tgz|$RUN/state.tgz|g; s|/tmp/scrollback.log|$RUN/scrollback.log|g; s|/tmp/agenthub-auth-watcher.pid|$RUN/watcher.pid|" sa/agent-runtime/common/server.js
PIN=$(grep -oP 'ARG CLAUDE_CODE_VERSION=\K.*' $WT/agent-runtime/claude/Dockerfile)
GOT=$(${CLI_BIN:-$HOME/cli/bin}/claude --version | cut -d' ' -f1)
[ "$PIN" = "$GOT" ] || { echo "CLI $GOT is not the release's pinned $PIN (npm i -g --prefix ~/cli @anthropic-ai/claude-code@$PIN)"; exit 1; }
CLI_BIN=${CLI_BIN:-$HOME/cli/bin} exec node $HERE/live-reel.mjs "$ID"
