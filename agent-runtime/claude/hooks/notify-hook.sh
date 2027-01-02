#!/usr/bin/env bash
# Claude Code Notification hook. Forwards ONLY genuine "the agent is waiting /
# asking" notifications to the backend. Permission notifications ("Claude needs
# your permission to use X") are dropped: in interactive mode the PreToolUse
# flow already prompts the user, and in autonomous mode nobody should be asked
# to approve tools at all — only real questions may reach the messengers.
payload="$(cat)"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${AGENTHUB_NODE_BIN:-node}"
if [ "$NODE_BIN" = "node" ] && [ -x "/mnt/c/Program Files/nodejs/node.exe" ]; then NODE_BIN="/mnt/c/Program Files/nodejs/node.exe"; fi
CURL_BIN="${AGENTHUB_CURL_BIN:-curl}"
if [ "$CURL_BIN" = "curl" ] && [ -x "/mnt/c/WINDOWS/system32/curl.exe" ]; then CURL_BIN="/mnt/c/WINDOWS/system32/curl.exe"; fi

body="$(printf '%s' "$payload" | "$NODE_BIN" -e '
  let d = "";
  process.stdin.on("data", c => d += c).on("end", () => {
    let p = {}; try { p = JSON.parse(d); } catch {}
    // The CLI names the kind of notification (2.1.x: permission_prompt, idle_prompt,
    // auth_success, elicitation_dialog, …). Only the permission prompt is handled
    // elsewhere; a completed login is not a question either. Everything else is the
    // agent waiting on a person. Matching the message text instead used to drop any
    // assistant question that happened to contain the word "permission".
    const kind = typeof p.notification_type === "string" ? p.notification_type : "";
    if (kind === "permission_prompt" || kind === "auth_success") return;
    // Older CLIs sent no notification_type; their permission prompt is the one fixed phrase.
    if (!kind && /^Claude needs your permission\b/.test(p.message || "")) return;
    let msg = p.message || "The agent is waiting for your reply.";
    let read = null;
    // The CLI writes a failed model call into the transcript as a text of the agent, with a mark.
    let failed = false;
    try {
      const fs = require("fs");
      const path = require("path");
      // Only a file under $HOME, judged by where links lead: the text read here is posted to
      // the chat of the owner, and a payload path out of the home (`..`, a planted symlink to a
      // mounted secret) would relay a file nobody chose to share. turn-notify-hook.mjs does the
      // same for Codex and Cursor.
      const home = fs.realpathSync(process.env.HOME || "/");
      const file = fs.realpathSync(p.transcript_path);
      if (home === path.parse(home).root || !path.isAbsolute(p.transcript_path) || !file.startsWith(home + path.sep)) throw 0;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let lines;
      try {
        if (!fs.fstatSync(fd).isFile()) throw 0;
        lines = fs.readFileSync(fd, "utf8").trim().split("\n");
      } finally { fs.closeSync(fd); }
      for (let i = lines.length - 1; i >= 0; i--) {
        let e; try { e = JSON.parse(lines[i]); } catch { continue; }
        if (e.type === "assistant" && e.message && Array.isArray(e.message.content)) {
          const t = e.message.content.filter(x => x.type === "text").map(x => x.text).join("\n").trim();
          if (t) { msg = read = t; failed = e.isApiErrorMessage === true; break; }
        }
      }
    } catch {}
    // After the skill reminder the last text is the reply to the reminder. The person gets the
    // answer before it, and with it what else was asked or answered since (#1090).
    let earlier = {};
    // Ties what is added to an answer to the turn it was made in (#1105).
    let turn;
    let reminderTurn = null;
    try { reminderTurn = require(process.argv[1]); } catch {}
    if (kind === "idle_prompt") {
      try {
        const notice = reminderTurn.idleMessage(p, read);
        if (notice) {
          msg = notice.message;
          if (notice.earlier) earlier = { earlier: notice.earlier, continued: true };
          else failed = false;
        }
        turn = reminderTurn.turnKey(p);
        reminderTurn.forget();
      } catch {}
    }
    // idle_prompt: Claude sits at its prompt a minute after answering. The relays still need the
    // event to open their thread; the hub must not take it for an open question (#343).
    const idle = kind === "idle_prompt" ? { idle: true } : {};
    process.stdout.write(JSON.stringify({ message: reminderTurn ? reminderTurn.whole(msg) : msg, event: "question", ...idle, ...earlier, ...(failed ? { failed } : {}), ...(turn ? { turn } : {}) }));
  });
' "$SCRIPT_DIR/../../common/reminder-turn.js")"

# Empty body = filtered out (permission notification) — nothing to forward.
[ -z "$body" ] && exit 0

# Through stdin: an answer can be longer than one argument may be.
printf '%s' "$body" | "$CURL_BIN" -fsS -X POST "${AGENTHUB_CALLBACK_URL}/notify" \
  -H "X-Agent-Token: ${AGENTHUB_CALLBACK_TOKEN}" \
  ${AGENTHUB_RUN_UID:+-H "X-Agent-Run: ${AGENTHUB_RUN_UID}"} \
  -H "Content-Type: application/json" \
  --data-binary @- >/dev/null 2>&1 || true
