#!/usr/bin/env bash
# Claude Code PreToolUse hook. Asks the backend whether the tool may run; the backend
# may prompt the user via Slack (interactive buttons). Falls back to the normal
# permission flow ("ask") when there is no out-of-band approver, or after the poll
# window (default 29 min) expires — in which case the backend defuses the chat prompt.
payload="$(cat)"

# Claude Code prints the reason of an "ask" in its dialog, and the Workspace shows it on the approval
# card (#835). A bare "Open AgentHub" there left the person guessing why they were asked with
# auto-approve on. Every text starts with that name: the card tells this hook from the
# session's other hooks by it. No quotes or backslashes, it goes into JSON as it is.
emit() {
  why='Open AgentHub'
  local answer="$1"
  case "$answer" in allow|allowAlways|deny) ;; *) policy_allows || answer=unconfirmed ;; esac
  case "$answer" in
    allow|allowAlways) pd=allow
      # It was made again after its question had been closed, and not in vain.
      compgen -G "${TMPDIR:-/tmp}/agenthub-late-approvals/*.closed" >/dev/null && late_approval --done ;;
    deny) pd=deny ;;
    unconfirmed) pd=deny
      why='Open AgentHub could not confirm that this tool may be used. Nothing was run. Try again in a moment.' ;;
    *) pd=ask; why="${2:-Open AgentHub asks you to confirm this.}"
      # The question stays open after this hook; its PermissionRequest hook goes on asking the hub (#1089).
      [ -n "${unreachable:-}" ] && [ -z "${account_email:-}" ] && [ "${AGENTHUB_MODE:-interactive}" = interactive ] && late_approval --note
      [ -n "${account_email:-}" ] && why="$why It would send the signed-in account's email address." ;;
  esac
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"%s","permissionDecisionReason":"%s"}}\n' "$pd" "$why"
  exit 0
}
late_approval() {
  printf '%s' "$payload" | AGENTHUB_LATE_REQUEST="${req:-}" node "$(dirname -- "$email_module")/late-approval.mjs" "$1" >/dev/null 2>&1
}
field() { # extract a top-level string field from JSON on stdin
  node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{let p={};try{p=JSON.parse(d)}catch{};process.stdout.write((p["'"$1"'"]||"")+"")})'
}

# One call to the hub: sets status and resp. A transfer that broke off has a status and perhaps a
# readable body, and a redirect has a body too; neither is an answer, so resp is set for a complete 2xx only.
hub() { # hub <max seconds> <curl arguments…>
  local out max="$1"; shift
  curl_exit=0
  out="$(curl -sS --connect-timeout 2 --max-time "$max" -w '\n%{http_code}' -H "X-Agent-Token: $AGENTHUB_CALLBACK_TOKEN" -H "X-Agent-Launch: ${AGENTHUB_MODEL_LAUNCH:-}" "$@" 2>/dev/null)" || { curl_exit=$?; status=000; resp=; return; }
  status="${out##*$'\n'}"
  case "$status" in 2??) resp="${out%$'\n'*}" ;; *) resp= ;; esac
}

# A request without a decision needs a policy answer of its own. Only MCP tools and the MCP resource
# tools have a policy (the same names as in mcp-policy-hook.sh). Three seconds at most, and only
# here, so a decided request takes no longer. Without a callback URL there is no policy to read.
policy_allows() {
  case "$tool" in mcp__*|ListMcpResources*|ReadMcpResource*) ;; *) return 0 ;; esac
  [ -z "${AGENTHUB_CALLBACK_URL:-}" ] && return 0
  hub 3 -X POST -H "Content-Type: application/json" -d "$req" "$AGENTHUB_CALLBACK_URL/mcp-policy"
  [ "$(printf '%s' "$resp" | field decision)" = allow ]
}

# AskUserQuestion asks the person something; it needs no one's permission (#252). Sent to the
# hub, it became an approval request ("Allow AskUserQuestion?") the person had to grant before
# the question itself appeared. "allow" still shows the CLI's question screen (2.1.287).
# Decided on the parsed top-level tool_name only: a text match on the payload would also allow
# any tool whose input happens to contain "tool_name":"AskUserQuestion", without approval.
tool="$(printf '%s' "$payload" | field tool_name)"
[ "$tool" = AskUserQuestion ] && emit allow

# The account-email check (account-email.mjs) runs here, before Claude Code's own privacy
# plugin and before any allow rule: 2.1.320 narrowed that plugin to the address used as a
# client's identity and stopped asking, so an allow-listed or auto-approved `curl --data` with
# the owner's address would otherwise send it. Permission to work unattended does not
# authorize publishing an identity (docs/agent-runtime-updates.md).
email_module="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/account-email.mjs"
req="$(printf '%s' "$payload" | node "$email_module")"
account_email=
case "$req" in *'"kind":"account-email"'*) account_email=1 ;; esac
unattended=
{ [ "${AGENTHUB_MODE:-interactive}" != interactive ] || [ "${AGENTHUB_AUTO_APPROVE:-0}" = 1 ]; } && unattended=1

deny_email() {
  reason="$(node --input-type=module -e 'const { MESSAGE } = await import(process.argv[1]); process.stdout.write(JSON.stringify(MESSAGE))' "file://$email_module")"
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":%s}}\n' "$reason"
  exit 0
}
# The backend reads the live mode and auto-approve flag; these are the values the pod started
# with, so a missing callback still refuses in a session that started unattended.
email_fallback() { [ -n "$unattended" ] && deny_email; emit ask "${1:-}"; }

if [ -z "${AGENTHUB_CALLBACK_URL:-}" ]; then
  why='Open AgentHub is not connected to this session and cannot answer. Please decide here.'
  [ -n "$account_email" ] && email_fallback "$why"
  emit ask "$why"
fi

# The live auto-approve flag is in this answer, so one lost request asked the person although
# auto-approve was on (#835): the hub is away for some seconds whenever it is updated. Repeat what
# can pass (no connection, a timeout, 408, 429, 5xx) and stop at a refusal, which stays one. Not
# answered from the pod's own AGENTHUB_AUTO_APPROVE: that is the flag's value at pod start, and
# would allow what the owner has switched off since. A replacement can take minutes (#891).
retry="${AGENTHUB_PERMISSION_RETRY_SECONDS:-300}"
[[ "$retry" =~ ^(0|[1-9][0-9]{0,2})$ ]] && ((retry <= 300)) || retry=300
pause=1
limit=5
started=$SECONDS
waiting=
# The CLI captures hook stderr. Report just the wait to the agent that writes the pod log.
report_wait() {
  local elapsed=$((SECONDS - started)) port="${AGENTHUB_PORT:-7681}"
  [[ "$port" =~ ^[0-9]{1,5}$ ]] || return 0
  curl -s --max-time 1 -H "X-Agent-Token: $AGENTHUB_CALLBACK_TOKEN" -H "Content-Type: application/json" \
    -d "{\"event\":\"permission-retry\",\"waiting\":$1,\"seconds\":$elapsed,\"curlExit\":$curl_exit}" \
    "http://127.0.0.1:$port/agenthub/turn" >/dev/null || true
}
# The session agent takes the request back when this hook is ended from outside, which is what happens when
# a person interrupts the agent (#1095). Every ending of its own says so first.
watch_request() { # watch_request <rest of the JSON>
  local port="${AGENTHUB_PORT:-7681}"
  [[ "$port" =~ ^[0-9]{1,5}$ ]] && [[ "${id:-}" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || return 0
  curl -s --max-time 1 -H "X-Agent-Token: $AGENTHUB_CALLBACK_TOKEN" -H "Content-Type: application/json" \
    -d "{\"event\":\"approval-request\",\"id\":\"$id\",$1}" "http://127.0.0.1:$port/agenthub/turn" >/dev/null
}
# Tried three times: if it is lost, a request that is handed on to late-approval.mjs would be taken back.
ended_by_itself() {
  local try
  for try in 1 2 3; do
    watch_request '"done":true' && return
    sleep 0.3
  done
}
end_wait() {
  if [ -n "$waiting" ]; then waiting=; report_wait false; fi
}
trap 'end_wait; [ -n "${id:-}" ] && [ -z "$interrupted" ] && ended_by_itself' EXIT
interrupted=
trap 'interrupted=1; exit 130' INT TERM HUP
while :; do
  hub "$limit" -X POST -H "Content-Type: application/json" -d "$req" "$AGENTHUB_CALLBACK_URL/permission"
  why=
  case "$status" in
    2??) [ -n "$resp" ] && break
      why='Open AgentHub sent no usable answer. Please decide here.' ;;
    ''|000|408|429|5??)
      if ((SECONDS - started + pause < retry)); then
        if [ -z "$waiting" ]; then waiting=1; report_wait true; fi
        sleep "$pause"
        pause=$((pause < 5 ? pause * 2 : 10))
        limit=$((started + retry - SECONDS))
        ((limit > 5)) && limit=5
        ((limit > 0)) && continue
      fi
      unreachable=1
      why='Open AgentHub could not be reached, so auto-approve and its other approval settings could not answer. Please decide here.' ;;
    *) why="Open AgentHub refused this approval request (HTTP $status). Please decide here." ;;
  esac
  [ -n "$account_email" ] && email_fallback "$why"
  emit ask "$why"
done

end_wait
dec="$(printf '%s' "$resp" | field decision)"
if [ -n "$account_email" ]; then
  [ "$dec" = deny ] && deny_email
  # "ask" is what a backend before 1.37.1 answers in an interactive session.
  [ "$dec" = ask ] && email_fallback
fi
[ -n "$dec" ] && [ "$dec" != "pending" ] && emit "$dec"
id="$(printf '%s' "$resp" | field id)"
[ -z "$id" ] && emit ask 'Open AgentHub sent no usable answer. Please decide here.'
watch_request "\"pid\":$$"
printf '%s' "$payload" | node "$(dirname -- "$email_module")/report-approval.mjs" "$id" >/dev/null 2>&1

# Poll for the decision on the wall clock (bash $SECONDS, so curl/node spawn time
# is included). Configurable window, default 29 min — a margin
# below the 1900s hook 'timeout' in settings.json, which is the hard cap.
poll="${AGENTHUB_PERMISSION_POLL_SECONDS:-1740}"
case "$poll" in ''|*[!0-9]*) poll=1740;; esac
# Leave room for the final poll and expiry under the CLI's 1900 s hook timeout even after a long outage.
((poll > 1850 - SECONDS)) && poll=$((1850 - SECONDS))
asked=$SECONDS
while [ $((SECONDS - asked)) -lt "$poll" ]; do
  if [ $((SECONDS - asked)) -lt 60 ]; then sleep 2; else sleep 5; fi
  hub 5 "$AGENTHUB_CALLBACK_URL/permission/$id"
  dec="$(printf '%s' "$resp" | field decision)"
  [ -n "$dec" ] && [ "$dec" != "pending" ] && emit "$dec"
done
# Gave up: tell the backend so it defuses the chat buttons. It answers with the final
# decision — if a click won the race against this expire, honor it ("expired" → ask).
hub 5 -X POST "$AGENTHUB_CALLBACK_URL/permission/$id/expire"
dec="$(printf '%s' "$resp" | field decision)"
case "$status" in ''|000|408|429|5??) unreachable=1 ;; esac
expired='Open AgentHub got no answer to this request in time. Please decide here.'
[ -n "$dec" ] && emit "$dec" "$expired"
emit ask "$expired"
