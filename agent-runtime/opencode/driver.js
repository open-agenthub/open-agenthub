'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ownArguments } = require('../common/prompt-argument');

const usage = require('../common/usage');
const { writeCredentialFile } = require('../common/credential-install');
const { validCredential } = require('./auth-watcher');

const LOGIN_SCRIPT = path.join(__dirname, 'login.sh');
const REFRESH_SCRIPT = path.join(__dirname, 'refresh-config.sh');
const RUN_SCRIPT = path.join(__dirname, 'run-task.sh');
// Set by installCredential, consumed by the next buildCommand. Kept on the server's env object
// rather than the child's, which is fixed when the server starts.
const REFRESH_FLAG = 'AGENTHUB_OPENCODE_REFRESH_CONFIG';
let nativeHistoryUnavailable = false;

function prepare(env) {
  if (env.AGENTHUB_STATE_RESTORED === undefined) {
    env.AGENTHUB_STATE_RESTORED = fs.existsSync('/tmp/.state-restored') ? '1' : '0';
  }

  // OPENCODE_API_KEY is how OpenCode Go (and Zen) authenticate without a stored login. Scrub it
  // from the long-lived server/shell env and pass it only to the agent child.
  const apiKey = env.OPENCODE_API_KEY;
  delete env.OPENCODE_API_KEY;
  if (apiKey) return { childEnv: { OPENCODE_API_KEY: apiKey } };
  // A custom endpoint's key, which the user config refers to as {env:AGENTHUB_MODEL_API_KEY}.
  const endpointKey = env.AGENTHUB_MODEL_API_KEY;
  delete env.AGENTHUB_MODEL_API_KEY;
  if (endpointKey) return { childEnv: { AGENTHUB_MODEL_API_KEY: endpointKey } };
  return undefined;
}

function rememberedSession(env) {
  try {
    const id = fs.readFileSync(path.join(env.HOME || '/home/agent', '.opencode', 'agenthub-session-id'), 'utf8').trim();
    return /^ses_[A-Za-z0-9]+$/.test(id) ? id : null;
  } catch { return null; }
}

/**
 * Why OpenCode must not start, or ''. In a session that runs as root, `/update` can put another version in the place of
 * the image's one, and the approvals are a plugin that is made for that one. Only the image names its version: a custom
 * image gets the program on a read-only mount.
 */
function otherVersion(env) {
  const wanted = env.OPENCODE_VERSION;
  if (!wanted) return '';
  const { stdout } = spawnSync('opencode', ['--version'], { env, encoding: 'utf8', timeout: 30000 });
  const found = String(stdout || '').trim();
  return found === wanted ? '' : `OpenCode does not start: this session needs version ${wanted}, but ${found.slice(0, 40) || 'an unknown one'} is installed. `
    + 'Approvals would not be certain with it. Pause and resume the session to get the right version back.';
}

// `trial`: the command is only looked at, not started (prompt-argument.js), and asking for the version takes 0.3 seconds.
function buildCommand(env, allowResume, { trial = false } = {}) {
  const problem = trial ? '' : otherVersion(env);
  if (problem) return { cmd: 'bash', args: ['-c', 'echo "$1" >&2; exit 1', 'opencode', problem] };
  // The default model in the user config was chosen for the login the session started with. A
  // login swapped in by the hub may be for another provider, and a Go model left in the config
  // would then fail every request, so the restart regenerates the config first. In the PTY, not
  // in installCredential: listing the Go catalogue runs the CLI for seconds, and the swap request
  // must answer before the hub's timeout.
  const refresh = env[REFRESH_FLAG] === '1';
  delete env[REFRESH_FLAG];
  const mode = (env.AGENTHUB_MODE || 'interactive').toLowerCase();
  const prompt = env.AGENTHUB_PROMPT || '';
  // --continue rather than a session id: OpenCode generates its own ids (ses_…) and has no way
  // to be handed one up front, while --continue picks the newest top-level session of the
  // project. Measured on 1.18.34: with no session to continue it starts a fresh one and exits 0,
  // so there is no missing-resume failure to fall back from.
  const restoredResume = allowResume && env.AGENTHUB_RESUME === '1' &&
    env.AGENTHUB_STATE_RESTORED === '1';

  if (mode === 'interactive') {
    const args = [];
    if (restoredResume) {
      const id = rememberedSession(env);
      args.push(...(id ? ['--session', id] : ['--continue']));
    }
    // The TUI submits --prompt as the first message, so a session created by an API arrives with
    // its task under way. Not on a resume, where the conversation already holds it. One argument:
    // as two, a task that begins with a dash is read as the next option.
    if (prompt && !restoredResume) args.push(`--prompt=${prompt}`);
    if (refresh) return { cmd: 'bash', args: [REFRESH_SCRIPT, ...args] };
    if (env.AGENTHUB_OPENCODE_LOGIN === '1') {
      return { cmd: 'bash', args: [LOGIN_SCRIPT, ...args] };
    }
    return { cmd: 'opencode', args };
  }

  // No --auto here. Approval is the policy plugin's job in every mode; the managed config sets
  // OpenCode's own rules to allow so a call the plugin let through is not asked a second time,
  // which `run` would answer by rejecting it.
  // The task is not among the arguments: run-task.sh says why and hands it over.
  const args = [RUN_SCRIPT, ...(restoredResume ? ['--continue'] : [])];
  if (refresh) args.unshift(REFRESH_SCRIPT);
  return { cmd: 'bash', args, taskOnStdin: true };
}

function isResumeCommand(command) {
  if (!command || !Array.isArray(command.args)) return false;
  if (command.cmd === 'bash' && ![LOGIN_SCRIPT, REFRESH_SCRIPT, RUN_SCRIPT].includes(command.args[0])) return false;
  if (command.cmd !== 'bash' && command.cmd !== 'opencode') return false;
  const args = ownArguments(command.args);
  return args.includes('--continue') || args.includes('--session');
}

// The canonical auth.json the entrypoint links OpenCode's data directory to, which is also
// stateDir/authFilename; the override only matters if the image moved it.
function credentialPath(env) {
  return env.OPENCODE_AUTH_FILE || null;
}

function installCredential(env, body, target, fsImpl = fs) {
  writeCredentialFile(target, body, fsImpl);
  env[REFRESH_FLAG] = '1';
}

function isMissingResume(output, exitCode) {
  if (exitCode === 0 || typeof output !== 'string') return false;
  return /session not found/i.test(output);
}

// OpenCode's own limit notices, read from the binary of opencode-ai 1.18.35 and seen again with 1.19.6.
// It composes two of them from an OpenCode Go/Zen error body and shows them as the session's
// retry status, then waits and retries instead of failing:
// "<limit name> usage limit reached. It will reset in 2 hours 15 minutes. To continue using this
// model now, enable usage from your available balance" (a Go window, retried after the
// response's retry-after) and "Free usage exceeded, subscribe to Go" (the free tier). The third
// is its text for an OpenAI `insufficient_quota` error. Every other limit message it shows is the
// provider's own text passed through, which is no OpenCode sentence to pin to.
// The TUI shows a retry status cut to 80 characters, which keeps the reset duration for any
// limit name of ordinary length; `opencode run` shows none, so limit-notice.mjs prints it there.
const limitPatterns = [
  { pattern: /usage limit reached\. It will reset in/i, resetsAt: resetFromDuration },
  { pattern: /Free usage exceeded, subscribe to Go/ },
  { pattern: /Quota exceeded\. Check your plan and billing details\./ }
];

// "It will reset in 1 day 3 hours" / "2 hours 15 minutes" / "less than a minute", the shapes
// OpenCode formats retry-after into. Relative, so unlike a wall-clock time it does not depend on a
// time zone the pod does not share with the person. An empty duration (no retry-after) is null.
function resetFromDuration(match, text, { secondsFromNow }) {
  const rest = text.slice(match.index + match[0].length, match.index + match[0].length + 60);
  if (/^\s*less than a minute/.test(rest)) return secondsFromNow(60);
  const parts = /^\s*(?:(\d+) days?)?\s*(?:(\d+) hours?)?\s*(?:(\d+) minutes?)?/.exec(rest);
  const seconds = (Number(parts[1] || 0) * 86400) + (Number(parts[2] || 0) * 3600) + (Number(parts[3] || 0) * 60);
  return seconds > 0 ? secondsFromNow(seconds) : null;
}

// The idle input box with its footer: what /clear waits for, and what says the TUI reads keys.
function inputBox(rows) {
  return rows.filter(row => /^\s*┃\s+Ask anything(?:…)?(?:\s|$)/.test(row)).length === 1 &&
    rows.some(row => /\btab\s+agents\s+ctrl\+p\s+commands\b/.test(row));
}

// A resumed session has no welcome hint. Its empty composer has three blank rows
// above the agent/model line. The command footer survives during work and adds Esc.
function startupIdleScreen(rows) {
  const footer = rows.findLastIndex(row => /\btab\s+agents\s+ctrl\+p\s+commands\b/.test(row));
  if (footer < 0 || /esc interrupt/i.test(rows[footer])) return false;
  return inputBox(rows) || (footer >= 5 && /^\s*╹▀/.test(rows[footer - 1]) &&
    /^\s*┃\s+\S/.test(rows[footer - 2]) &&
    rows.slice(footer - 5, footer - 2).every(row => /^\s*┃\s*$/.test(row)));
}

module.exports = {
  modelCatalog: require('./model-catalog'),
  // No command takes a model in 1.18.35; the switch walks the picker (model-switch.js).
  modelSwitch: { run: require('./model-switch').run },
  contextClearCommand: '/new',
  // /new redraws the welcome screen before creating a session. Waiting for its transcript
  // would deadlock the handover. Match the welcome composer's text and command footer:
  // the graphical logo and ellipsis can arrive through OSC 66, which headless xterm skips.
  contextClearScreen: inputBox,
  // 1.18.35 drops keys typed before this box is drawn, about 2.7 s after the spawn in a PTY;
  // Claude Code and Codex keep them and need no such wait (docs/session-starting.md).
  inputReadyScreen: startupIdleScreen,
  startupIdleScreen,
  slashCommands: require('./slash-commands'),
  limitPatterns,
  // ~/.local/share/opencode is linked to ~/.opencode by the entrypoint, so the session database,
  // undo snapshots and auth.json all live here. auth.json is excluded via authFilename; the MCP
  // OAuth store and logs are not state worth carrying either.
  modelEvidence: 'projection',
  name: 'OpenCode', stateDir: '.opencode', authFilename: 'auth.json',
  stateExcludes: ['.opencode/mcp-auth.json', '.opencode/log', '.opencode/bin'],
  attachmentCapabilities: Object.freeze({
    nativeImages: false, localImagePaths: true, mcpImages: true }),
  sameTranscriptConversation(previous, next) {
    return path.basename(previous) === path.basename(next);
  },
  transcriptIdentity(file) {
    return path.basename(path.dirname(file)) + ':' + path.basename(file);
  },
  findTranscript({ env, home, fs: fileSystem, onModel }) {
    const id = rememberedSession(env);
    if (!id) return null;
    let unavailable = false;
    const native = require('./store-transcript').exportTranscript({ home, sessionID: id, onModel, fsImpl: fileSystem, env,
      onUnavailable() {
        unavailable = true;
        if (!nativeHistoryUnavailable) console.log('[agent] Native OpenCode history unavailable; using snapshot history (store missing, busy or schema changed).');
        nativeHistoryUnavailable = true;
      } });
    if (!unavailable) nativeHistoryUnavailable = false;
    if (native) return native;
    const snapshot = path.join(home, '.opencode', 'agenthub-transcripts', id + '.jsonl');
    try { return fileSystem.statSync(snapshot).isFile() ? snapshot : null; } catch { return null; }
  },
  // The session database is OpenCode's own record of every response (docs/usage-tracking.md).
  readUsage({ env, home, fs: fileSystem }) {
    return usage.readOpenCodeUsage(path.join(env.OPENCODE_HOME || path.join(home, '.opencode'), 'opencode.db'),
      { fs: fileSystem });
  },
  buildCommand, isResumeCommand, isMissingResume, prepare,
  credentialPath, validCredential, installCredential,
  // The policy plugin reports chat.message and session.idle to /agenthub/turn (next-turn.mjs).
  turnHooks: true,
  // It reads plain keys one by one, which is slow for long texts and not safe for every character.
  pastesReplies: true,
  // 1.18.35 stops a working turn on the second Escape only, and only with a pause between them.
  // With one, an interrupting message was queued behind a 30 s turn instead (#224).
  interruptKeys: ['\x1b', '\x1b']
};
