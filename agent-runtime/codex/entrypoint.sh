#!/usr/bin/env bash
set -euo pipefail

export AGENTHUB_STATE_DIR=.codex
COMMON_ENTRYPOINT=/opt/session-agent/common/entrypoint-common.sh
if [ -f /opt/agenthub/session-agent/common/entrypoint-common.sh ]; then
  COMMON_ENTRYPOINT=/opt/agenthub/session-agent/common/entrypoint-common.sh
fi
source "$COMMON_ENTRYPOINT"

export CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
# Archives written before the driver excluded them can carry a half-installed app-server daemon
# package; the TUI runs with --no-daemon now, so drop it rather than let it fill the home volume.
rm -rf "$CODEX_HOME/packages" "$CODEX_HOME/app-server-daemon"
mkdir -p "$CODEX_HOME"
chmod 700 "$CODEX_HOME"
umask 077
# Copies of config.toml restored from an archive written before #446. The pinned CLI keeps none
# itself (checked with `codex mcp add`), but one would hold the MCP servers' literal header values.
rm -f "$CODEX_HOME"/config.toml?*
printf '%s\n' 'cli_auth_credentials_store = "file"' > "$CODEX_HOME/config.toml"
# The model chosen at create (#461), a top-level key, so before any table. A custom endpoint's
# model is written with its provider below instead. JSON's string escapes are valid TOML ones, and
# the backend admits no whitespace or control characters in the id.
if [ "${AGENTHUB_AUTH_MODE:-}" != "customendpoint" ] && [ -n "${AGENTHUB_MODEL_NAME:-}" ]; then
  node -e 'process.stdout.write("model = " + JSON.stringify(process.env.AGENTHUB_MODEL_NAME.trim()) + "\n")' >> "$CODEX_HOME/config.toml"
fi
# Straight after the first line: the provider selection is top-level keys, which have to come
# before the first table header below (docs/custom-model-endpoints.md).
if [ "${AGENTHUB_AUTH_MODE:-}" = "customendpoint" ]; then
  node "$RUNTIME/codex/model-provider.js" >> "$CODEX_HOME/config.toml"
fi
# Always omit runtime-owned server names from user MCP so they cannot be spoofed.
if [ -n "${AGENTHUB_USER_MCP:-}" ]; then
  node "$RUNTIME/codex/mcp-config.js" "$AGENTHUB_USER_MCP" agenthub_browser agenthub_sessions agenthub_files agenthub_network >> "$CODEX_HOME/config.toml"
fi
# The built-in servers start with the pod's values, not with what Codex or a project sets
# (docs/builtin-server-config.md).
node "$RUNTIME/common/builtin-servers.js"
node "$RUNTIME/codex/mcp-config.js" --builtin >> "$CODEX_HOME/config.toml"
node "$RUNTIME/codex/mcp-config.js" --managed "${AGENTHUB_USER_MCP:-}"
chmod 600 "$CODEX_HOME/config.toml"

# Appends the project-trust table and writes the caller's system prompt, after config.toml is
# complete so the MCP tables above survive. Without pre-accepted trust the interactive TUI stops
# on its folder-trust question and a session created with a task never starts it.
CODEX_WORKDIR="${AGENTHUB_WORKDIR:-/workspace}"
[ -d "$CODEX_WORKDIR" ] || CODEX_WORKDIR="/workspace"
node "$RUNTIME/codex/session-prompt.mjs" "$CODEX_HOME" "$CODEX_HOME/config.toml" "$CODEX_WORKDIR"

# State restore always precedes authentication, and archived credentials are never trusted.
rm -f "$CODEX_HOME/auth.json"
case "${AGENTHUB_AUTH_MODE:-}" in
apikey)
  if [ -z "${CODEX_API_KEY:-}" ]; then
    echo "[entrypoint] ERROR: CODEX_API_KEY is required for API-key authentication." >&2
    exit 1
  fi
  if [ "${AGENTHUB_MODE:-interactive}" = "interactive" ]; then
    printf '%s\n' "$CODEX_API_KEY" | codex login --with-api-key
    unset CODEX_API_KEY
    [ ! -f "$CODEX_HOME/auth.json" ] || chmod 600 "$CODEX_HOME/auth.json"
  fi
  ;;
customendpoint)
  # No login and no watcher: config.toml selects the provider written above, and the key reaches
  # the CLI child only, through driver.prepare. The probe fails the start with a reason when the
  # server lacks the Responses API or cannot be reached.
  node "$RUNTIME/common/model-endpoint.js" probe responses
  ;;
subscription)
  AUTH_EXPECT_CREATE=1
  AUTH_BASELINE_SHA256=""
  if [ -f /secrets/codex/auth.json ]; then
    cp /secrets/codex/auth.json "$CODEX_HOME/auth.json"
    chmod 600 "$CODEX_HOME/auth.json"
    AUTH_BASELINE_SHA256="$(node -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
' "$CODEX_HOME/auth.json")"
    AUTH_EXPECT_CREATE=0
    echo "[entrypoint] Codex login restored from secret."
  fi

  if [ -n "${AGENTHUB_CALLBACK_URL:-}" ] && [ -n "${AGENTHUB_CALLBACK_TOKEN:-}" ]; then
    AGENTHUB_CODEX_AUTH_EXPECT_CREATE="$AUTH_EXPECT_CREATE" \
      AGENTHUB_CODEX_AUTH_BASELINE_SHA256="$AUTH_BASELINE_SHA256" \
      node "$RUNTIME/codex/auth-watcher.js" &
    echo "$!" > /tmp/agenthub-auth-watcher.pid
  fi
  if [ ! -f "$CODEX_HOME/auth.json" ] && [ "${AGENTHUB_MODE:-interactive}" = "interactive" ]; then
    export AGENTHUB_CODEX_DEVICE_AUTH=1
  fi
  ;;
*)
  echo "[entrypoint] ERROR: unsupported Codex authentication mode." >&2
  exit 1
  ;;
esac

# Codex reads ~/.agents/skills, not ~/.claude/skills.
sync_skill_library --link-agents

export AGENTHUB_DRIVER="$RUNTIME/codex/driver.js"
echo "[entrypoint] Starting session-agent (mode=${AGENTHUB_MODE:-interactive}, resume=${AGENTHUB_RESUME:-0}, runtime=$RUNTIME)"
exec node "$RUNTIME/common/server.js"
