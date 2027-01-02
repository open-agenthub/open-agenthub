#!/usr/bin/env bash
set -Eeuo pipefail

# A start without a watcher must never signal a PID left by a previous start.
rm -f /tmp/agenthub-auth-watcher.pid

# A step that fails here ends the container before the session agent exists to say why, and
# without a termination message the session list shows only Kubernetes' "Error" (#244).
# BASH_COMMAND is the command as written, before expansion, so no secret value reaches it. -E
# carries the trap into functions such as sync_skill_library.
trap 'rc=$?; printf "entrypoint: %s failed (exit %s)" "${BASH_COMMAND:0:300}" "$rc" \
  > "${TERMINATION_MESSAGE_PATH:-/dev/termination-log}" 2>/dev/null || true' ERR

RUNTIME=/opt/session-agent
if [ -d /opt/agenthub/session-agent ]; then
  RUNTIME=/opt/agenthub/session-agent
  export PATH="/opt/agenthub/bin:$PATH"
fi
export RUNTIME
# An optional variable may have been removed between pod creation and startup.
# Check presence here, before a CLI filters the sessions server's environment.
if [ -n "${AGENTHUB_SECRET_ENV:-}" ]; then
  AGENTHUB_SECRET_ENV="$(node -e '
    process.stdout.write(process.env.AGENTHUB_SECRET_ENV.split(",")
      .filter(name => Object.hasOwn(process.env, name)).join(","))
  ')"
fi
# Custom images may supply a different Git. Leave their command resolution intact.
# Scheduled runs reuse a fixed pod template, so read policy at each start.
export AGENTHUB_COMMIT_TRAILER=0
if [[ -n ${AGENTHUB_CALLBACK_URL:-} && -n ${AGENTHUB_CALLBACK_TOKEN:-} && $(command -v git || true) == /usr/bin/git ]] &&
   trailer=$(node "$RUNTIME/common/trailer-policy.js" 2>/dev/null) && [[ $trailer == 1 ]]; then
  export AGENTHUB_COMMIT_TRAILER=1
  export PATH="$RUNTIME/common/git-tools:$PATH"
fi
export AGENTHUB_FILES_MCP_ENABLED=1
# Built-ins are added after the mounted configuration; apply the same startup policy
# before any runtime-specific configurator can add them again.
MCP_STARTUP_FLAGS="$(node "$RUNTIME/common/mcp-startup-policy.js")"
eval "$MCP_STARTUP_FLAGS"
# The local skills proxy in front of the hub's skill-library server, so uploads and
# downloads can name a path instead of quoting file content into the agent's context.
# It only takes over an entry the hub actually injected; set to 0 to keep the plain
# HTTP entry instead.
export AGENTHUB_SKILLS_MCP_ENABLED="${AGENTHUB_SKILLS_MCP_ENABLED:-1}"

: "${AGENTHUB_STATE_DIR:?AGENTHUB_STATE_DIR is required}"
mkdir -p "$HOME/.ssh" "$HOME/$AGENTHUB_STATE_DIR"

# Keep generic tool scratch files private. The pod separately prepares a sticky /tmp
# subPath: the CLI's messaging socket setup checks /tmp directly, ignoring TMPDIR.
export TMPDIR="$HOME/tmp"
mkdir -p "$TMPDIR"
chmod 700 "$TMPDIR"

[ -f /secrets/creds/git_user_name ]  && git config --global user.name  "$(cat /secrets/creds/git_user_name)"
[ -f /secrets/creds/git_user_email ] && git config --global user.email "$(cat /secrets/creds/git_user_email)"

if [ -f /secrets/creds/ssh_key ]; then
  cp /secrets/creds/ssh_key "$HOME/.ssh/id"; chmod 600 "$HOME/.ssh/id"
  export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/id -o IdentitiesOnly=yes -o UserKnownHostsFile=/secrets/creds/known_hosts -o StrictHostKeyChecking=yes"
  git config --global core.sshCommand "$GIT_SSH_COMMAND"
fi

# One credential store holds both connected-provider OAuth tokens and manually stored
# PATs, every entry bound to its own host. There is deliberately no second, host-less
# credential helper: the one that used to serve a stored GitLab PAT was registered
# globally and answered with the user's token for any host that returned 401.
git config --global --unset-all credential.helper 2>/dev/null || true
if [ -f /secrets/gitcreds/credentials ]; then
  cp /secrets/gitcreds/credentials "$HOME/.git-credentials" && chmod 600 "$HOME/.git-credentials"
  git config --global credential.helper store
fi

# Derives gh/glab/gt config from that same store, so a manual PAT authenticates the CLIs
# exactly like a connected provider does. That is what retired the GITLAB_TOKEN export
# this used to fall back to — which also keeps the token out of the session environment,
# where `env` and every subprocess could read it.
"$RUNTIME/common/setup-cli-auth.sh" || echo "[entrypoint] WARN: gh/glab/gt auth setup failed"

# The commit author of each selected token, per host (docs/git-credentials.md). After the owner's
# own user.name/user.email above, so for a remote on that host the token's identity wins.
node "$RUNTIME/common/git-identity.js" /secrets/gitcreds/authors || echo "[entrypoint] WARN: git author setup failed"

# The agent settings a repository brings (docs/project-agent-settings.md). Before anything reads the
# repository. A session that should run without them must not start with them; the script has already said
# why, which the ERR trap above would overwrite.
if ! node "$RUNTIME/common/project-settings.js"; then exit 1; fi

export AGENTHUB_STATE_RESTORED=0
if [ "${AGENTHUB_RESUME:-0}" = "1" ] && [ -n "${AGENTHUB_STATE_GET_URL:-}" ]; then
  echo "[entrypoint] Downloading session state from S3 …"
  [ "${AGENTHUB_S3_INSECURE:-0}" = "1" ] && CURL_K="-k" || CURL_K=""
  if curl -fsS $CURL_K -o /tmp/state.tgz "$AGENTHUB_STATE_GET_URL" &&
     # Older state contains configuration backups with MCP credentials; never restore those copies.
     tar xzf /tmp/state.tgz --exclude=".claude/backups" --exclude="./.claude/backups" -C "$HOME" 2>/dev/null; then
    touch /tmp/.state-restored
    export AGENTHUB_STATE_RESTORED=1
    echo "[entrypoint] State restored."
  else
    echo "[entrypoint] WARN: no saved state – starting fresh without history."
  fi
fi

# /tmp outlives a restart of the container: a report of the start before would be told again.
rm -f /tmp/agenthub-mcp-report.json /tmp/agenthub-mcp-names.json
MCP_SOURCE=""
if [ "${AGENTHUB_HAS_MCP:-0}" = "1" ] && [ -f /secrets/mcp/mcp.json ]; then
  MCP_SOURCE=/secrets/mcp/mcp.json
  # Before the built-in servers are added and before any agent's converter: one rule for all names
  # (docs/mcp-server-names.md). In the environment and not in a file, which the agent could change
  # while the hooks still go by it.
  AGENTHUB_MCP_NAMES="$(node "$RUNTIME/common/mcp-names.js" "$MCP_SOURCE" "${AGENTHUB_STATE_DIR#.}")"
  export AGENTHUB_MCP_NAMES
  if [ -f /tmp/agenthub-mcp-names.json ]; then MCP_SOURCE=/tmp/agenthub-mcp-names.json; fi
fi
# What the user configured, without the built-in servers: Codex and Cursor add those themselves.
AGENTHUB_USER_MCP="$MCP_SOURCE"

MERGED_MCP=0
# A builtin is only merged when this image actually ships it. A custom image may omit a server while the
# enabling flags are instance-wide and not gated per agent. An unconditional `node` on a missing
# module exits non-zero, and under `set -e` in a sourced script that aborts the entrypoint: on an
# instance with the browser or the spawn MCP switched on, an OpenClaw session died with
# MODULE_NOT_FOUND before the agent ever started.
merge_builtin_mcp() {
  module="$RUNTIME/$1/$2"
  if [ ! -f "$module" ]; then
    echo "[entrypoint] builtin MCP '$1' is enabled but not shipped in this image; skipping."
    return 0
  fi
  node "$module" "$MCP_SOURCE"
  MCP_SOURCE=/tmp/agenthub-mcp.json
  MERGED_MCP=1
}

if [ "${AGENTHUB_BROWSER_ENABLED:-0}" = "1" ]; then
  merge_builtin_mcp browser configure-claude.mjs
fi
if [ "${AGENTHUB_SPAWN_MCP_ENABLED:-0}" = "1" ]; then
  merge_builtin_mcp sessions configure.mjs
fi
if [ "${AGENTHUB_NETWORK_MCP_ENABLED:-0}" = "1" ]; then
  merge_builtin_mcp network configure.mjs
fi
if [ "${AGENTHUB_FILES_MCP_ENABLED:-0}" = "1" ]; then
  merge_builtin_mcp files configure.mjs
fi
# Only ever rewrites an existing skill-library entry, so there is nothing to do without a
# config — and writing one here would hand the agent an empty .mcp.json it never had. Goes
# through merge_builtin_mcp for the same reason the others do: an image that does not ship
# skills/ must skip the step, not abort the entrypoint on MODULE_NOT_FOUND.
if [ "${AGENTHUB_SKILLS_MCP_ENABLED:-0}" = "1" ] && [ -n "$MCP_SOURCE" ]; then
  merge_builtin_mcp skills configure.mjs
fi
if [ "$MERGED_MCP" = "1" ]; then
  export AGENTHUB_MCP_CONFIG=/tmp/agenthub-mcp.json
elif [ -n "$MCP_SOURCE" ]; then
  export AGENTHUB_MCP_CONFIG="$MCP_SOURCE"
fi
# AGENTHUB_MCP_CONFIG stays outside the workspace on purpose. This used to be copied to
# $AGENTHUB_WORKDIR/.mcp.json, which with a single repository is the clone itself — an
# untracked file in a tree the agent is about to commit. It did not even work: measured
# against Claude Code 2.1.283, a project .mcp.json server reports "⏸ Pending approval
# (run `claude` to approve)" and is never connected to, so an unattended session got
# nothing from it. Codex and Cursor ignore the file outright — each reads its own config,
# which its entrypoint writes under $HOME (verified with `codex mcp list` and
# `cursor-agent mcp list`, the latter naming its locations in the error itself).
# Claude's central equivalent is written by claude/mcp-config.mjs.

# Materializes the user's skill library (own + shared + project) into ~/.claude/skills; the
# session agent keeps pulling it while the session runs (common/skills.js, server.js). Called by
# each runtime's entrypoint after the state restore above, so skills removed from the library
# since the last run are cleaned up via the manifest. --link-agents adds ~/.agents/skills, the
# directory Codex, Cursor and OpenClaw read instead (docs/skill-library-sync.md).
sync_skill_library() {
  if [ "${1:-}" = "--link-agents" ]; then
    node "$RUNTIME/common/skills.js" --link-agents \
      || echo "[entrypoint] WARN: could not link ~/.agents/skills - continuing."
  fi
  [ -n "${AGENTHUB_CALLBACK_URL:-}" ] && [ -n "${AGENTHUB_CALLBACK_TOKEN:-}" ] || return 0
  if node "$RUNTIME/common/skills.js" --pull; then
    echo "[entrypoint] Skills synced."
  else
    echo "[entrypoint] WARN: skills sync failed - continuing without library skills."
  fi
  # Upward sync: skills created inside earlier runs of this session (restored from the state
  # archive, unmanaged by the hub) are imported into the library.
  node "$RUNTIME/common/skills-sync-up.js" \
    || echo "[entrypoint] WARN: local skill import failed - continuing."
}
