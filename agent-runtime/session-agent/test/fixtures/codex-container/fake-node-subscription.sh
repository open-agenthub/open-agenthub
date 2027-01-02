#!/bin/sh
set -eu
# Startup policy is evaluated before MCP configurators in every session.
if [ "$1" = "/opt/session-agent/common/mcp-startup-policy.js" ]; then
  exec /usr/local/bin/node "$@"
fi
if [ "$1" = "-e" ]; then
  exec /usr/local/bin/node "$@"
fi
# Leaves the repository's agent settings out, or brings them back; runs on every start.
if [ "$1" = "/opt/session-agent/common/project-settings.js" ]; then
  exec /usr/local/bin/node "$@"
fi
# Writes the values the built-in MCP servers start with; runs on every start.
if [ "$1" = "/opt/session-agent/common/builtin-servers.js" ]; then
  exec /usr/local/bin/node "$@"
fi
# Gives the configured MCP servers the names they have in the session.
if [ "$1" = "/opt/session-agent/common/mcp-names.js" ]; then
  exec /usr/local/bin/node "$@"
fi
if [ "$1" = "/opt/session-agent/codex/mcp-config.js" ]; then
  exec /usr/local/bin/node "$@"
fi
# The shared entrypoint always enables the files MCP, so every start runs this.
if [ "$1" = "/opt/session-agent/files/configure.mjs" ]; then
  exec /usr/local/bin/node "$@"
fi
if [ "$1" = "/opt/session-agent/skills/configure.mjs" ]; then
  exec /usr/local/bin/node "$@"
fi
# Writes the global AGENTS.md and the project-trust table; runs on every start.
if [ "$1" = "/opt/session-agent/codex/session-prompt.mjs" ]; then
  exec /usr/local/bin/node "$@"
fi
if [ "$1" = "/opt/session-agent/browser/configure-claude.mjs" ]; then
  exec /usr/local/bin/node "$@"
fi
if [ "$1" = "/opt/session-agent/sessions/configure.mjs" ]; then
  exec /usr/local/bin/node "$@"
fi
if [ "$1" = "/opt/session-agent/common/server.js" ]; then
  test -z "${CODEX_API_KEY+x}"
  cmp /fixtures/subscription-auth.json "$CODEX_HOME/auth.json"
  test "$(stat -c %a "$CODEX_HOME/auth.json")" = 600
  test "$(stat -c %a "$CODEX_HOME/config.toml")" = 600
  grep -Fx 'cli_auth_credentials_store = "file"' "$CODEX_HOME/config.toml" >/dev/null
  grep -Fx '[mcp_servers.fixture]' "$CODEX_HOME/config.toml" >/dev/null
  grep -Fx 'command = "fixture-command"' "$CODEX_HOME/config.toml" >/dev/null
  # The built-in servers and the local skill proxy start through the launcher, in config.toml and in
  # the managed file that /etc/codex links to in a session (docs/builtin-server-config.md).
  test "$(stat -c %a /tmp/agenthub-codex-managed.toml)" = 600
  for config in "$CODEX_HOME/config.toml" /tmp/agenthub-codex-managed.toml; do
    for server in agenthub_browser:browser agenthub_sessions:sessions agenthub_files:files skill-library:skills; do
      grep -Fx "[mcp_servers.${server%%:*}]" "$config" >/dev/null
      grep -Fx "args = [\"-i\", \"/usr/local/bin/node\", \"/opt/session-agent/common/builtin-server.mjs\", \"${server#*:}\"]" \
        "$config" >/dev/null
    done
  done
  test "$(stat -c %a /tmp/agenthub-builtin-env.json)" = 600
  grep -F '"RUNTIME":"/opt/session-agent"' /tmp/agenthub-builtin-env.json >/dev/null
  # The url it replaced must be gone: leaving both in would give the agent two servers
  # of the same name, and the one without the path argument might win.
  if grep -F 'hub.invalid' "$CODEX_HOME/config.toml" >/dev/null; then
    echo 'the replaced skill-library url is still in config.toml' >&2
    exit 1
  fi
  mcp_list=$(/usr/local/bin/node \
    /usr/local/lib/node_modules/@openai/codex/bin/codex.js mcp list)
  printf '%s\n' "$mcp_list" | grep -F fixture >/dev/null
  printf '%s\n' "$mcp_list" | grep -F fixture-command >/dev/null
  # `codex mcp list` parses config.toml, so it also proves the pinned CLI
  # accepts the fields of the runtime-owned server entries.
  printf '%s\n' "$mcp_list" | grep -F agenthub_browser >/dev/null
  printf '%s\n' "$mcp_list" | grep -F agenthub_sessions >/dev/null
  printf '%s\n' "$mcp_list" | grep -F agenthub_files >/dev/null
  # Also proves the pinned CLI accepts a hyphenated server name in a table header.
  printf '%s\n' "$mcp_list" | grep -F skill-library >/dev/null
  # The trust table is appended after the MCP tables, and `codex mcp list` above only
  # succeeds if that append left the file parseable — without the pre-accepted trust the
  # interactive TUI stops on its folder-trust question and a session with a task never runs.
  grep -Fx 'trust_level = "trusted"' "$CODEX_HOME/config.toml" >/dev/null
  echo subscription-config-auth-fixture-ok
  exit 0
fi
exit 2
