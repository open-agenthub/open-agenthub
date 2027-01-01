#!/usr/bin/env bash
set -u

NODE_BIN="${AGENTHUB_NODE_BIN:-node}"
CURL_BIN="${AGENTHUB_CURL_BIN:-curl}"
if [ "$NODE_BIN" = "node" ] && [ -x "/mnt/c/Program Files/nodejs/node.exe" ]; then NODE_BIN="/mnt/c/Program Files/nodejs/node.exe"; fi
if [ "$CURL_BIN" = "curl" ] && [ -x "/mnt/c/WINDOWS/system32/curl.exe" ]; then CURL_BIN="/mnt/c/WINDOWS/system32/curl.exe"; fi
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
APPROVAL_HOOK="${AGENTHUB_APPROVAL_HOOK:-$SCRIPT_DIR/pretooluse-hook.sh}"

render_settings() {
  # The skill reminder needs the runtime root, not the hooks directory AGENTHUB_RUNTIME
  # points at here; common/ sits one level above it.
  # Quoted: the local fallback interpreter above resolves to a path with a space in it,
  # and the hook command is handed to a shell.
  SKILL_REMINDER="'$NODE_BIN' '${RUNTIME:-/opt/session-agent}/common/skill-reminder-hook.mjs'"
  FLEET_TURN="'$NODE_BIN' '${RUNTIME:-/opt/session-agent}/common/fleet-turn-hook.mjs'"
  # Every mode gets the same PreToolUse pair. Unattended modes used to register only the
  # MCP matcher, which left auto-approve unreachable for them: the session flag is read in
  # the backend's /permission endpoint, and that endpoint is called by nothing but
  # pretooluse-hook.sh. An autonomous session therefore ran under --permission-mode
  # acceptEdits alone and stalled on the first Bash, WebFetch or WebSearch call with
  # "requires approval" — no prompt reaching anyone, no auto-approve answering it.
  #
  # The MCP timeout is 1900 for the same reason as the interactive one: this script
  # delegates to the approval hook, whose poll window (AGENTHUB_PERMISSION_POLL_SECONDS,
  # default 1740s) has to fit inside it. With auto-approve on, /permission answers "allow"
  # on the first POST and nothing polls at all.
  #
  # The MCP resource tools go to the policy hook with the mcp__ tools, not to the approval hook
  # alone: they read from an MCP server, and a blocked server must not be readable through them.
  # Matched by prefix, because Claude Code also matches a tool's aliases (ReadMcpResource for
  # ReadMcpResourceTool): an exact-name exclusion let the alias through to the approval matcher,
  # and every resource read filed an approval request beside the policy's deny.
  #
  # The second PermissionRequest hook waits beside an open question for a hub that was away. Claude Code ends a
  # hook at its limit, does not start it again and keeps the question, so the limit is a day.
  #
  # PermissionRequest and PostToolUse on AskUserQuestion open and close a question for the
  # Workspace (#343), which shows its text from the tool input rather than from the screen.
  cat <<JSON
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command", "command": "$FLEET_TURN", "timeout": 10 } ] }
    ],
    "PermissionRequest": [
      { "hooks": [ { "type": "command", "command": "$FLEET_TURN", "timeout": 10 } ] },
      { "matcher": "^(?!AskUserQuestion$)", "hooks": [ { "type": "command", "command": "'$NODE_BIN' '${AGENTHUB_RUNTIME:-/opt/session-agent/claude/hooks}/late-approval.mjs'", "timeout": 86400 } ] }
    ],
    "StopFailure": [
      { "hooks": [ { "type": "command", "command": "$FLEET_TURN", "timeout": 10 } ] }
    ],
    "Notification": [
      { "hooks": [ { "type": "command", "command": "${AGENTHUB_RUNTIME:-/opt/session-agent/claude/hooks}/notify-hook.sh" } ] }
    ],
    "PreToolUse": [
      { "matcher": "^(mcp__|ListMcpResources|ReadMcpResource)", "hooks": [ { "type": "command", "command": "${AGENTHUB_RUNTIME:-/opt/session-agent/claude/hooks}/mcp-policy-hook.sh", "timeout": 1900 } ] },
      { "matcher": "^(?!mcp__|ListMcpResources|ReadMcpResource)", "hooks": [ { "type": "command", "command": "${AGENTHUB_RUNTIME:-/opt/session-agent/claude/hooks}/pretooluse-hook.sh", "timeout": 1900 } ] }
    ],
    "PostToolUse": [
      { "matcher": "^(Edit|Write|MultiEdit|NotebookEdit|Bash)$", "hooks": [ { "type": "command", "command": "$SKILL_REMINDER --mark work", "timeout": 10 } ] },
      { "matcher": ".*upload_skill$", "hooks": [ { "type": "command", "command": "$SKILL_REMINDER --mark uploaded", "timeout": 10 } ] },
      { "matcher": "^AskUserQuestion$", "hooks": [ { "type": "command", "command": "$FLEET_TURN", "timeout": 10 } ] }
    ],
    "Stop": [
      { "hooks": [ { "type": "command", "command": "$SKILL_REMINDER", "timeout": 10 },
        { "type": "command", "command": "$FLEET_TURN", "timeout": 10 } ] },
      { "hooks": [ { "type": "command", "command": "'$NODE_BIN' '${RUNTIME:-/opt/session-agent}/common/turn-notify-hook.mjs' --completion", "timeout": 5 } ] }
    ]
  }
}
JSON
}

if [ "${1:-}" = "--settings" ]; then
  render_settings
  exit 0
fi

payload="$(cat)"

emit_deny() {
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Blocked by the session MCP sharing policy"}}'
  exit 0
}

continue_flow() {
  # The sharing policy said nothing against this call, so the ordinary approval decides it
  # — in every mode. Returning "{}" instead (as unattended modes did) hands the call back
  # to the CLI's own permission flow, which in a -p run with no terminal is a refusal that
  # auto-approve never gets the chance to overrule.
  printf '%s' "$payload" | "$APPROVAL_HOOK"
  exit $?
}

# Claude Code's MCP resource tools reach an MCP server without the mcp__ prefix, so the policy
# has to see them too; their "server" argument names the server, and the backend decides them as
# a server-level block. Keep the list in step with the matchers in render_settings and with
# McpPolicyMatcher.IsResourceTool.
fields="$(printf '%s' "$payload" | "$NODE_BIN" -e '
  let data = "";
  process.stdin.on("data", chunk => data += chunk).on("end", () => {
    let payload = {};
    try { payload = JSON.parse(data); } catch {}
    const tool = typeof payload.tool_name === "string" ? payload.tool_name : "";
    const server = payload.tool_input && typeof payload.tool_input.server === "string" ? payload.tool_input.server : "";
    // The hub knows a server by its configured name (common/mcp-names.js).
    const names = require(process.argv[1]);
    process.stdout.write(JSON.stringify({ tool: names.configuredTool(tool), server: names.configuredServer(server) }));
  });
' "$SCRIPT_DIR/../../common/mcp-names.js")"
tool="$(printf '%s' "$fields" | "$NODE_BIN" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.stdout.write(JSON.parse(d).tool))')"

case "$tool" in
  mcp__*|ListMcpResources*|ReadMcpResource*) ;;
  *) continue_flow ;;
esac

# What the last answer of /mcp-policy said about the session being restricted. The owner can
# add or lift restrictions while the pod runs, so AGENTHUB_MCP_POLICY (set when the pod was
# built) alone goes stale. Kept under the pod's private TMPDIR, which no restored archive brings
# back from an earlier pod.
RESTRICTED_STATE="${TMPDIR:-/tmp}/agenthub-mcp-policy-restricted"

remember_restricted() {
  printf '%s' "$1" > "$RESTRICTED_STATE.$$" 2>/dev/null && mv -f "$RESTRICTED_STATE.$$" "$RESTRICTED_STATE" 2>/dev/null
  rm -f "$RESTRICTED_STATE.$$" 2>/dev/null
}

fail_closed() {
  # No usable answer for this call. In a restricted session the ordinary approval is not a safe
  # fallback: a participant could allow the very tool the owner blocked, and auto-approve would
  # allow it without anyone asked. Either source saying "restricted" denies; the agent can
  # rewrite the state file but not the pod's environment, so deleting the file cannot lift a
  # restriction the pod started with.
  if [ "${AGENTHUB_MCP_POLICY:-0}" = "1" ] || [ "$(cat "$RESTRICTED_STATE" 2>/dev/null)" = "1" ]; then
    emit_deny
  fi
  continue_flow
}

if [ -z "${AGENTHUB_CALLBACK_URL:-}" ]; then
  fail_closed
fi

request="$fields"

if ! response="$("$CURL_BIN" -fsS --connect-timeout 1 --max-time 3 \
  -X POST \
  -H "X-Agent-Token: ${AGENTHUB_CALLBACK_TOKEN:-}" \
  -H 'Content-Type: application/json' \
  --data "$request" \
  "${AGENTHUB_CALLBACK_URL}/mcp-policy" 2>/dev/null)"; then
  fail_closed
fi

# Prints "<decision> <restricted>", restricted being 1, 0 or "-" when the answer does not say.
# A "deny" is honoured on its own; "restricted" only feeds the remembered state, so an answer
# that carries the decision alone still decides the call.
if ! parsed="$(printf '%s' "$response" | "$NODE_BIN" -e '
  let data = "";
  process.stdin.on("data", chunk => data += chunk).on("end", () => {
    let response;
    try { response = JSON.parse(data); } catch { process.exit(1); }
    if (!response || typeof response !== "object" || !["allow", "deny"].includes(response.decision))
      process.exit(1);
    const restricted = response.decision === "deny" || response.restricted === true ? "1"
      : response.restricted === false ? "0" : "-";
    process.stdout.write(response.decision + " " + restricted);
  });
')"; then
  fail_closed
fi

decision="${parsed%% *}"
restricted="${parsed##* }"
[ "$restricted" != "-" ] && remember_restricted "$restricted"

if [ "$decision" = "deny" ]; then
  emit_deny
fi
continue_flow
