#!/usr/bin/env bash
set -euo pipefail

# Before every start of OpenClaw (driver.js), not only in the entrypoint: the CLI can start again in the same pod.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/no-foreign-code.sh"
AGENTHUB_OPENCLAW_RULES="$(node "$SCRIPT_DIR/session-rules.js")"
export AGENTHUB_OPENCLAW_RULES
# A limited session runs its commands with sh: bash can read ~/.bashrc also for a single command.
# And the .env of a project must not name the folders with settings and sign-ins of other agents.
if [ -n "$AGENTHUB_OPENCLAW_RULES" ]; then
  export SHELL=/bin/sh CODEX_HOME="${CODEX_HOME:-$HOME/.codex}" CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
fi
exec openclaw "$@"
