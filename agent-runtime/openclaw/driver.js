'use strict';

const fs = require('node:fs');
const path = require('node:path');

const usage = require('../common/usage');
const { escapeRegExp } = require('../common/model-switch');
const { writeCredentialFile } = require('../common/credential-install');
const { importToSqlite, validStore } = require('./sync-auth-profiles');

// Never `openclaw` itself: the script sets first what the session may do.
const START_SCRIPT = path.join(__dirname, 'start.sh');
const LOGIN_SCRIPT = path.join(__dirname, 'login.sh');

const API_KEY_ENVS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CURSOR_API_KEY'];

// The hub-managed JSON the entrypoint exports; the default is what the entrypoint sets when
// nothing overrides OPENCLAW_STATE_DIR.
function credentialPath(env) {
  return env.OPENCLAW_AUTH_FILE || null;
}

function validCredential(buffer) {
  try {
    return validStore(JSON.parse(buffer.toString('utf8')));
  } catch {
    return false;
  }
}

// OpenClaw reads its credentials from the agent's SQLite store, not from the JSON the hub
// manages, so a swapped file has to be imported the same way the entrypoint and login.sh do —
// otherwise the restarted agent would keep running on the previous login.
function installCredential(env, body, target, fsImpl = fs) {
  writeCredentialFile(target, body, fsImpl);
  importToSqlite({ ...env, OPENCLAW_AUTH_FILE: target });
}

function prepare(env) {
  if (env.AGENTHUB_STATE_RESTORED === undefined) {
    env.AGENTHUB_STATE_RESTORED = fs.existsSync('/tmp/.state-restored') ? '1' : '0';
  }

  // Pod mounts only the selected OpenClawApiKeySource key. Scrub all known
  // provider keys from the long-lived parent and pass present ones only to the child.
  const childEnv = {};
  for (const name of API_KEY_ENVS) {
    if (env[name]) {
      childEnv[name] = env[name];
      delete env[name];
    }
  }
  return Object.keys(childEnv).length > 0 ? { childEnv } : undefined;
}

function sessionId(env) {
  return env.AGENTHUB_OPENCLAW_SESSION_ID || env.AGENTHUB_CLAUDE_SESSION_ID || '';
}

function agentId(env) {
  return env.AGENTHUB_OPENCLAW_AGENT_ID || 'main';
}

// The TUI opens a new chat for an unknown key. The hub's session UUID and the
// native transcript filename are both different from the key the TUI follows.
function savedChat(env) {
  try {
    const dir = path.join(env.OPENCLAW_STATE_DIR || path.join(env.HOME, '.openclaw'),
      'agents', agentId(env), 'sessions');
    const file = path.join(dir, 'sessions.json');
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const index = JSON.parse(raw);
    if (!index || typeof index !== 'object' || Array.isArray(index)) throw new Error();
    let found = false;
    const prefix = 'agent:' + agentId(env) + ':';
    let selected;
    for (const [key, row] of Object.entries(index)) {
      if (!key.startsWith(prefix) && key !== 'global') continue;
      // /session accepts spaces, punctuation and Unicode. The full key is one CLI argument.
      if (/^(?:subagent:|cron:|acp:|hook:|heartbeat$)/i.test(key.slice(prefix.length))) continue;
      found = true;
      if (/[\u0000-\u001f\u007f]/.test(key)) continue;
      const at = row?.lastInteractionAt ?? row?.updatedAt;
      if (!Number.isFinite(at) || !/^[a-z0-9_-]+$/i.test(row?.sessionId || '')) continue;
      // Use the local archive directory. A previous pod's absolute sessionFile need not exist here.
      const file = path.join(dir, row.sessionId + '.jsonl');
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || !stat.size) continue;
      if (!selected || at > selected.at) selected = { key, at };
    }
    if (!found) return null;
    if (selected) return selected.key;
  } catch { /* An unreadable index needs the same advice as a missing one. */ }
  const message = 'OpenClaw could not find a saved chat. Check the saved session before resuming.';
  try { fs.writeFileSync(env.TERMINATION_MESSAGE_PATH || '/dev/termination-log', message); } catch {}
  throw new Error(message);
}

function buildCommand(env, allowResume) {
  const mode = (env.AGENTHUB_MODE || 'interactive').toLowerCase();
  const prompt = env.AGENTHUB_PROMPT || '';
  const sid = sessionId(env);
  const restoredResume = allowResume && env.AGENTHUB_RESUME === '1' &&
    env.AGENTHUB_STATE_RESTORED === '1';

  if (mode === 'interactive') {
    const args = ['tui', '--local'];
    const key = restoredResume && savedChat(env);
    if (key) args.push('--session', key);
    // `--message <text>` is documented as "Send an initial message after connecting": the TUI
    // comes up and submits the task itself, so an API-created session is already working when a
    // person opens its terminal. OpenClaw has no positional prompt on `tui`, unlike the other
    // runtimes, and `agent --message` would answer once and exit with nothing to take over.
    //
    // Never on a resume: the restored session already holds the task, and sending it again would
    // make the agent start its work from the top.
    if (prompt && !restoredResume) args.push('--message', prompt);
    const notice = restoredResume && !key
      ? { notice: 'There was no saved chat yet. Send a message to begin.' } : {};
    if (env.AGENTHUB_OPENCLAW_LOGIN === '1') {
      return { cmd: 'bash', args: [path.join(__dirname, 'login.sh'), ...args], ...notice };
    }
    return { cmd: 'bash', args: [START_SCRIPT, ...args], startsCli: true, ...notice };
  }

  const args = ['agent', '--local', '--agent', agentId(env)];
  if (restoredResume && sid) args.push('--session-id', sid);
  args.push('--message', prompt);
  return { cmd: 'bash', args: [START_SCRIPT, ...args], startsCli: true };
}

function isResumeCommand(command) {
  if (!command || !Array.isArray(command.args)) return false;
  const args = command.args;
  if (command.cmd !== 'bash' || ![START_SCRIPT, LOGIN_SCRIPT].includes(args[0])) return false;
  const sessionIndex = args.indexOf('--session');
  if (sessionIndex >= 0 && typeof args[sessionIndex + 1] === 'string' &&
    args[sessionIndex + 1].length > 0) {
    return true;
  }
  const sessionIdIndex = args.indexOf('--session-id');
  return sessionIdIndex >= 0 && typeof args[sessionIdIndex + 1] === 'string' &&
    args[sessionIdIndex + 1].length > 0;
}

function isMissingResume(output, exitCode) {
  if (exitCode === 0 || typeof output !== 'string') return false;
  return /no session found(?: with id)?/i.test(output) ||
    /session not found/i.test(output) ||
    /unknown session(?: id)?/i.test(output);
}

// The notices openclaw 2026.7.1-2 (the pinned version) prints when its upstream is at a limit,
// read from dist/*.js: "Your Codex usage limit is reached.", "<period> Codex usage limit is
// reached", "check your account for subscription or usage limits, then try again.",
// "API rate limit reached. Please try again later." and the 429 explanation. None carries a
// reset time the hub could parse, so the default applies.
const limitPatterns = [
  { pattern: /Codex usage limit is reached/ },
  { pattern: /check your account for subscription or usage limits/ },
  { pattern: /API rate limit reached\. Please try again later\./ },
  { pattern: /returned HTTP 429 before replying/ }
];

// OpenClaw loads an image named in the prompt only from its own directories (its media, canvas
// and workspace under the state dir, and its tmp dir). Verified on 2026.7.1-2: a path under
// /workspace is detected and then dropped with "Local media path is not under an allowed
// directory", and the model gets the path as text; the same file under media/ arrives as image
// content. A copy rather than a link, because the check runs on the resolved path.
function terminalAttachmentPath(file, { env, home, fs: files = fs }) {
  const stateDir = env.OPENCLAW_STATE_DIR || path.join(home, '.openclaw');
  const dir = path.join(stateDir, 'media', 'agenthub', file.id);
  files.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, file.name);
  files.copyFileSync(file.localPath, target);
  return target;
}

// Each agent's conversations, `<id>.jsonl`; the `.trajectory.jsonl` beside each repeats the same
// responses for replay and would double every count.
const openClawSessionReader = usage.readerPerRoot(usage.openClawUsageRecord);
function readUsage({ env, home, fs: files = fs }) {
  const stateDir = env.OPENCLAW_STATE_DIR || path.join(home, '.openclaw');
  const sessions = usage.listFiles(path.join(stateDir, 'agents'), files, (name, full) =>
    name.endsWith('.jsonl') && !name.endsWith('.trajectory.jsonl') &&
    path.basename(path.dirname(full)) === 'sessions');
  return openClawSessionReader(stateDir)(sessions, files);
}

module.exports = {
  slashCommands: require('./slash-commands'),
  // Verified on 2026.7.1-2 (docs/design/live-model-switch.md): `/model <provider>/<model>` switches
  // the running session, keeps it, and is stored with OpenClaw's session, so a restart with resume
  // stays on it. It takes any id without checking it; a wrong one fails at the next turn.
  // OpenClaw reports no turns to the session agent, so its own status line ("local ready | idle")
  // is what says that it waits for input.
  modelSwitch: {
    command: model => '/model ' + model,
    confirm: model => new RegExp('^\\s*model set to ' + escapeRegExp(model) + '\\s*$'),
    idleScreen: rows => rows.some(row => /\|\s*idle\s*$/.test(row))
  },
  readUsage,
  limitPatterns,
  // authFilename: AgentHub Secret key + root state-tar exclusion under ~/.openclaw/.
  // stateExcludes: nested agent-store credentials (JSON + SQLite) for every agent id.
  // Runtime restore imports Secret into agents/main/agent/ via sync-auth-profiles.js.
  modelEvidence: 'activity',
  name: 'OpenClaw', stateDir: '.openclaw', authFilename: 'auth-profiles.json',
  attachmentCapabilities: Object.freeze({
    nativeImages: false, localImagePaths: true, mcpImages: true }),
  stateExcludes: [
    '.openclaw/agents/main/agent/auth-profiles.json',
    '.openclaw/agents/main/agent/openclaw-agent.sqlite',
    '.openclaw/agents/main/agent/openclaw-agent.sqlite-wal',
    '.openclaw/agents/main/agent/openclaw-agent.sqlite-shm',
    '.openclaw/agents/*/agent/auth-profiles.json',
    '.openclaw/agents/*/agent/openclaw-agent.sqlite',
    '.openclaw/agents/*/agent/openclaw-agent.sqlite-wal',
    '.openclaw/agents/*/agent/openclaw-agent.sqlite-shm',
    // Codex as the engine of a model keeps a home directory here, and session-rules.js may set it aside. OpenClaw writes these
    // files again at its start. The threads beside them are saved: without them Codex begins a new one.
    ...['.openclaw', '.openclaw/.agenthub-left-out'].flatMap(root => ['auth.json', '.credentials.json', 'config.toml*', 'logs_*', 'log', 'tmp', '.tmp', 'shell_snapshots']
      .map(name => `${root}/agents/*/agent/codex-home/${name}`)),
    // Copies of session files (terminalAttachmentPath); the originals stay in session storage.
    '.openclaw/media/agenthub',
    // OpenClaw rotates up to five copies of openclaw.json on every config write. Copies written
    // before #446 hold literal MCP header values, and none is read on a resume.
    '.openclaw/openclaw.json.bak*'
  ],
  terminalAttachmentPath,
  buildCommand, isResumeCommand, isMissingResume, prepare,
  credentialPath, validCredential, installCredential
};
