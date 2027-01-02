#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/apply-default-model.sh"

# In the terminal and not in the entrypoint or in driver.installCredential: OpenClaw needs about ten seconds for it, a person
# should see why, and the hub's request for a change of the account must answer before that.
echo "[openclaw] Signing in to OpenClaw, this takes up to half a minute."
node "$SCRIPT_DIR/sign-in.js" import
# The sign-in decides which provider this session talks to, and OpenClaw's default model does not follow it.
apply_default_model "$(node "$SCRIPT_DIR/sign-in.js" provider)" || true
exec openclaw "$@"
