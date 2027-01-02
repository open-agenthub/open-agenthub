'use strict';

const fs = require('node:fs');
const path = require('node:path');
const usage = require('../common/usage');
const { escapeRegExp } = require('../common/model-switch');
const { ownArguments } = require('../common/prompt-argument');

// Since 0.160 the TUI turns its mouse capture off again but stays on the alternate screen with
// alternate-scroll set, so the web terminal turns the wheel into arrow keys: Codex reads those as
// prompt history and nothing scrolls. Inline mode writes into the normal scrollback, which
// xterm.js scrolls natively whatever the CLI does with the mouse.
// --no-daemon: by default the TUI copies a ~400 MB app-server package into
// ~/.codex/packages and talks to it as a background daemon. A pod runs exactly one TUI, so the
// daemon buys nothing, and a state archive that caught the package half-installed restored a
// `current` link without its binary — every later start then failed with "daemon executable
// not found". In-process, the TUI needs neither the package nor the daemon's pid bookkeeping.
// The pod is the sandbox; the managed PreToolUse hook owns every approval. A native
// approval dialog would race the Workspace prompt and can leave the TUI waiting after approval.
const TUI_FLAGS = ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access',
  '--ask-for-approval', 'never'];
// Session pods already isolate the process and forbid the namespaces bubblewrap needs.
// Keep managed hooks active: they enforce policy and route unattended approvals before tools run.
// Without --skip-git-repo-check, exec refuses a start folder that is not in a Git repository. A session with
// several repositories starts above them, and one without a repository has none; the TUI takes both.
const EXEC_FLAGS = ['--sandbox', 'danger-full-access', '--json', '--dangerously-bypass-hook-trust', '--skip-git-repo-check'];
// Where the id of this session's Codex thread is kept, inside the state directory so the
// archive a pause uploads carries it to the next resume.
const THREAD_ID_FILE = 'agenthub-thread-id';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function prepare(env) {
  if (env.AGENTHUB_STATE_RESTORED === undefined) {
    env.AGENTHUB_STATE_RESTORED = fs.existsSync('/tmp/.state-restored') ? '1' : '0';
  }
  const selected = require('../common/native-checkpoint').resolve(env, codexHome(env), fs, rememberedThreadId(env, fs));
  if (selected) fs.writeFileSync(path.join(codexHome(env), THREAD_ID_FILE), selected + '\n', { mode: 0o600 });

  // Scoped to the agent child in every mode. This used to skip interactive sessions on the
  // assumption that those are always subscription logins, which an autonomous run converted to
  // interactive (docs/session-mode-conversion.md) breaks. The shipped entrypoint consumes the
  // key with `codex login --with-api-key` before this runs, so when the key is still here it is
  // the only credential the session has — dropping it leaves the TUI on a login screen nobody
  // can complete.
  const apiKey = env.CODEX_API_KEY;
  delete env.CODEX_API_KEY;
  if (apiKey) return { childEnv: { CODEX_API_KEY: apiKey } };
  // A custom endpoint's key, read by Codex through the provider's env_key (codex/model-provider.js).
  const endpointKey = env.AGENTHUB_MODEL_API_KEY;
  delete env.AGENTHUB_MODEL_API_KEY;
  if (endpointKey) return { childEnv: { AGENTHUB_MODEL_API_KEY: endpointKey } };
  return undefined;
}

function codexHome(env) {
  return env.CODEX_HOME || path.join(env.HOME || '/home/agent', '.codex');
}

function rememberedThreadId(env, fileSystem) {
  try {
    const id = fileSystem.readFileSync(path.join(codexHome(env), THREAD_ID_FILE), 'utf8').trim();
    return UUID.test(id) ? id : '';
  } catch {
    return '';
  }
}

// `resume <id>` when the thread id is known, `resume --last` only for archives from before
// the id was recorded. --last is "newest rollout wins": a `codex` someone ran from the shell
// tab, or a thread the TUI opened with /new, becomes the session's conversation on the next
// resume and the real one is silently left behind. The id names exactly one thread.
function resumeTarget(env) {
  return rememberedThreadId(env, fs) || '--last';
}

// A resumed thread answers on the model recorded in it, not on config.toml's `model`: verified on
// 0.167.0, where `resume <id>` with a changed config still sent every turn to the old model and
// `resume <id> --model <id>` moved it, with the thread intact (docs/design/live-model-switch.md).
// Without the flag a model chosen in the edit dialog or the Workspace picker would apply to a
// fresh start only, and a restart would quietly undo a live switch.
function resumeModelArgs(env) {
  const model = String(env.AGENTHUB_MODEL_NAME || '').trim();
  return model ? ['--model', model] : [];
}

function buildCommand(env, allowResume) {
  const mode = (env.AGENTHUB_MODE || 'interactive').toLowerCase();
  const restoredResume = allowResume && env.AGENTHUB_RESUME === '1' &&
    env.AGENTHUB_STATE_RESTORED === '1';
  if (mode === 'interactive') {
    const args = [...TUI_FLAGS];
    if (env.AGENTHUB_MODEL_EFFORT) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(env.AGENTHUB_MODEL_EFFORT));
    if (restoredResume) args.push('resume', resumeTarget(env), ...resumeModelArgs(env));
    // `codex [OPTIONS] [PROMPT]` — the CLI's own help calls the positional the "optional user
    // prompt to start the session", and it keeps the TUI, so an API-created session is already
    // working when a person opens it. Left out on a resume: `resume` is a subcommand there and a
    // trailing prompt would both fail to parse and restate a task the thread already contains.
    // A fresh start inside a running pod (a resume that found nothing) reads config.toml, which
    // the entrypoint wrote with the model the pod started on; a live switch since then is newer.
    if (!restoredResume) args.push(...resumeModelArgs(env));
    const initialPrompt = env.AGENTHUB_PROMPT || '';
    if (initialPrompt && !restoredResume) args.push('--', initialPrompt);
    if (env.AGENTHUB_CODEX_DEVICE_AUTH === '1') {
      return { cmd: 'bash', args: [path.join(__dirname, 'device-login.sh'), ...args] };
    }
    return { cmd: 'codex', args };
  }

  const args = ['exec', ...EXEC_FLAGS];
  if (env.AGENTHUB_MODEL_EFFORT) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(env.AGENTHUB_MODEL_EFFORT));
  if (restoredResume) args.push('resume', resumeTarget(env), ...resumeModelArgs(env));
  // `exec` reads a lone "-" as "take the task from stdin", also behind the separator, and would
  // wait for ever on a terminal nobody types into.
  const task = env.AGENTHUB_PROMPT || '';
  args.push('--', task === '-' ? '- ' : task);
  return { cmd: 'codex', args };
}

function isResumeArgument(value) {
  return value === '--last' || UUID.test(value || '');
}

function isResumeCommand(command) {
  if (!command || !Array.isArray(command.args)) return false;
  const args = ownArguments(command.args);
  if (command.cmd === 'bash') {
    return args[0] === path.join(__dirname, 'device-login.sh') && isTuiResume(args.slice(1));
  }
  if (command.cmd !== 'codex') return false;
  if (args[0] !== 'exec') return isTuiResume(args);
  const at = resumeOffset(args, EXEC_FLAGS.length + 1);
  const withModel = args[at + 2] === '--model' && typeof args[at + 3] === 'string' && args[at + 3].length > 0;
  return args.length === at + (withModel ? 4 : 2) && EXEC_FLAGS.every((flag, index) => args[index + 1] === flag) &&
    args[at] === 'resume' && isResumeArgument(args[at + 1]);
}

function resumeOffset(args, offset) {
  // The driver can insert just this pair between its fixed flags and resume.
  return args[offset] === '-c' && /^model_reasoning_effort="(low|medium|high|xhigh|max|ultra)"$/.test(args[offset + 1])
    ? offset + 2 : offset;
}

function isTuiResume(args) {
  const at = resumeOffset(args, TUI_FLAGS.length);
  const withModel = args[at + 2] === '--model' && typeof args[at + 3] === 'string' && args[at + 3].length > 0;
  return args.length === at + (withModel ? 4 : 2) &&
    TUI_FLAGS.every((flag, index) => args[index] === flag) &&
    args[at] === 'resume' && isResumeArgument(args[at + 1]);
}

function isMissingResume(output, exitCode) {
  if (exitCode === 0 || typeof output !== 'string') return false;
  return /no saved (?:session|conversation|thread) found(?: to resume)?/i.test(output) ||
    /no session found with id\b/i.test(output);
}

function listRollouts(root, fileSystem) {
  const found = [];
  const walk = dir => {
    let entries;
    try { entries = fileSystem.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/^rollout-.*\.jsonl$/.test(entry.name)) {
        try { found.push({ file: full, mtimeMs: fileSystem.statSync(full).mtimeMs }); } catch {}
      }
    }
  };
  walk(root);
  return found;
}

function readSessionMeta(file, fileSystem) {
  let head;
  try { head = fileSystem.readFileSync(file, 'utf8'); } catch { return null; }
  const firstLine = head.slice(0, head.indexOf('\n') === -1 ? head.length : head.indexOf('\n'));
  try {
    const line = JSON.parse(firstLine);
    if (line && line.type === 'session_meta' && line.payload && typeof line.payload.id === 'string') {
      return line.payload;
    }
  } catch {}
  return null;
}

// Codex picks the thread id itself and writes the rollout as
// $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<timestamp>-<id>.jsonl, first line `session_meta`.
// On a resume by id the file already exists and is appended to; on a fresh start it only exists
// after the first turn, so this runs on every persistence tick until it finds one. The id is
// recorded next to the state so the next resume names it instead of taking whatever is newest.
function findTranscript({ env, fs: fileSystem, launchedAt, cwd, pid }) {
  const home = codexHome(env);
  if (pid) {
    try {
      const active = JSON.parse(fileSystem.readFileSync(path.join(home, 'agenthub-active', pid + '.json'), 'utf8'));
      if (UUID.test(active.id) && active.cwd === cwd && active.at >= (launchedAt || 0) - 1000 &&
          typeof active.file === 'string' && active.file.startsWith(path.join(home, 'sessions') + path.sep) &&
          active.file.endsWith('-' + active.id + '.jsonl')) {
        if (active.cleared === true) env.AGENTHUB_CONVERSATION_CLEARED = '1';
        if (typeof active.previousFile === 'string') env.AGENTHUB_PREVIOUS_TRANSCRIPT = active.previousFile;
        if (rememberedThreadId(env, fileSystem) !== active.id) {
          fileSystem.writeFileSync(path.join(home, THREAD_ID_FILE), active.id + '\n');
        }
        return active.file;
      }
    } catch {}
  }
  const rollouts = listRollouts(path.join(home, 'sessions'), fileSystem);
  const remembered = rememberedThreadId(env, fileSystem);
  if (remembered) {
    const match = rollouts.find(entry => entry.file.endsWith('-' + remembered + '.jsonl'));
    if (match) return match.file;
  }
  // Another recent rollout is not evidence for the committed generation.
  if (env.AGENTHUB_REQUIRE_NATIVE_RESUME === '1') return null;
  // Only rollouts written since this process started: the restored archive may hold threads
  // from a shell-tab `codex`, and the one touched after launch is the one the agent is in.
  const fresh = rollouts
    .filter(entry => entry.mtimeMs >= (launchedAt || 0) - 1000)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const entry of fresh) {
    const meta = readSessionMeta(entry.file, fileSystem);
    if (!meta || !UUID.test(meta.id)) continue;
    try { fileSystem.writeFileSync(path.join(home, THREAD_ID_FILE), meta.id + '\n'); } catch {}
    return entry.file;
  }
  return null;
}

// Every rollout under the session's CODEX_HOME belongs to this session: the home is per session
// and carried across resumes by the state archive, so summing all of them covers /new, a thread
// started from a shell tab and threads Codex archived itself.
const codexRolloutReader = usage.readerPerRoot(usage.codexUsageRecord);
function readUsage({ env, fs: fileSystem = fs }) {
  const home = codexHome(env);
  const rollouts = ['sessions', 'archived_sessions'].flatMap(dir =>
    usage.listFiles(path.join(home, dir), fileSystem, name => /^rollout-.*\.jsonl$/.test(name)));
  return codexRolloutReader(home)(rollouts, fileSystem);
}

// CODEX_HOME is where the entrypoint restores the secret to; it defaults to ~/.codex, which is
// also what stateDir/authFilename name, so the override only matters when the image moved it.
function credentialPath(env) {
  return env.CODEX_HOME ? path.join(env.CODEX_HOME, 'auth.json') : null;
}

// The CLI's own usage-limit notices, read from the string table of @openai/codex 0.165.0 (the
// pinned version): the TUI's "You've hit your usage limit." / "Usage limit reached" /
// "You've reached your usage limit." and the error codes `exec --json` emits
// (usage_limit_reached, rate_limit_reached, workspace_*_usage_limit_reached, quota_exceeded).
// The JSON body carries `resets_at` (unix seconds) or `reset_after_seconds`; the TUI's
// "Try again at 3:15 PM" is in the person's locale and is left for them to read.
const limitPatterns = [
  { pattern: /You've (?:hit|reached) your usage limit/i, resetsAt: resetFromJson },
  { pattern: /\bUsage limit reached\b/, resetsAt: resetFromJson },
  { pattern: /\b(?:workspace_(?:owner|member)_)?usage_limit_reached\b|\brate_limit_reached\b|\bquota_exceeded\b/, resetsAt: resetFromJson }
];

function resetFromJson(match, text, { secondsFromNow }) {
  const window = text.slice(Math.max(0, match.index - 400), match.index + 400);
  const at = /"resets?_at"\s*:\s*(\d{9,13})/.exec(window);
  if (at) return Number(at[1]);
  const after = /"reset_after_seconds"\s*:\s*(\d+)/.exec(window);
  return after ? secondsFromNow(Number(after[1])) : null;
}

function nativeIdentity({ file, env, fs: fileSystem }) {
  return rememberedThreadId(env, fileSystem) ||
    (/-([0-9a-f-]{36})\.jsonl$/i.exec(path.basename(file)) || [])[1] || path.basename(file);
}

// The screen without what the TUI animates on its own while a turn runs (#562,
// docs/stalled-turns.md). Verified on 0.167.0: the status row's bullet alternates • and ◦, and
// a parenthesis after its header counts the turn's time, as in "◦ Working (2m 29s • esc to
// interrupt) · 1 background terminal running". A row wider than the terminal is cut with "…",
// and where it is cut moves whenever the time gets a digit longer (59s, 1m 00s, 10m 00s), so
// the row is kept only up to that parenthesis. The header before it stays: a reasoning summary
// changes it. "Reconnecting... waiting for network" is the status row of a model endpoint Codex
// cannot reach, which it retries with no limit.
const STATUS_ROW = /^(\s*)[•◦](?=\s)/;
const STATUS_TIME = /\s\(\d+[hms](?:\s|$|\u2026).*$/;
function progressScreen(rows) {
  let reconnecting = false;
  const key = rows.map(row => {
    if (/\bReconnecting\.\.\. waiting for network\b/.test(row)) reconnecting = true;
    return STATUS_ROW.test(row) ? row.replace(STATUS_ROW, '$1').replace(STATUS_TIME, '') : row;
  }).join('\n');
  return { key, reconnecting };
}

module.exports = {
  supportsProviderSwitch: true,
  providerSwitchExitKeys: ['/exit', '\r'],
  nativeIdentity,
  checkpointNativeIdentity: context => require('../common/native-checkpoint').save(
    context.env, codexHome(context.env), context.fs, nativeIdentity(context)),
  modelCatalog: require('./model-catalog'),
  failedTurnEnded: require('./turn-activity').failedTurnEnded,
  progressScreen,
  // Resume replays earlier › rows and can push the welcome banner off screen. Only the
  // last composer counts. It stays visible during a turn too, below the animated status.
  startupIdleScreen(rows) {
    const prompt = rows.findLastIndex(row => /^\s*›/.test(row));
    return prompt >= 0 && /^\s*›\s+Ask Codex to do anything\s*$/.test(rows[prompt]) &&
      !rows.slice(0, prompt).findLast(row => row.trim())?.match(/esc to interrupt|^[•◦] .*\(\d+[hms]\b/i);
  },
  // /clear, not /new: both start a fresh thread and keep the old one resumable, but from 0.165.0
  // /new in a git checkout first asks "Where should the new conversation run?", and the
  // `worktrees = false` requirement that suppressed it is ignored as a removed feature. The
  // context-clear flow then waited out that menu and the handover was lost (#336). /clear has no
  // such picker in 0.160.0 or 0.165.0; it also wipes the terminal, which the Workspace replays
  // from its own scrollback anyway.
  contextClearCommand: '/clear',
  // Codex creates its rollout only on the first prompt. Its fresh welcome screen is the
  // native acknowledgement of /clear; requiring the sole empty composer rejects an old turn.
  contextClearScreen: rows => rows.some(row => />_ .*\bCodex\b/.test(row)) &&
    rows.filter(row => /^\s*›/.test(row)).length === 1 &&
    rows.some(row => /^\s*›\s+Ask Codex to do anything\s*$/.test(row)),
  slashCommands: require('./slash-commands'),
  // Verified on 0.167.0 (docs/design/live-model-switch.md): `/model <slug>` switches the running
  // thread and keeps it, "for this session only" — a restart resumes on AGENTHUB_MODEL_NAME, which
  // the hub updates once this confirms. A slug outside the CLI's own list is refused, which is
  // what a custom endpoint's ids are; the hub applies those on a restart instead.
  modelSwitch: {
    command: model => '/model ' + model,
    confirm: model => new RegExp('Model changed to ' + escapeRegExp(model) + '(?:\\s|$)'),
    refused: /Model '[^']*' is unavailable/
  },
  modelEvidence: 'transcript',
  name: 'Codex', stateDir: '.codex', authFilename: 'auth.json',
  limitPatterns,
  // The TUI log only grows and the tmp dirs are per-process scratch; neither is needed to
  // resume, and every byte of them is re-compressed on each state archive.
  // packages/ is the TUI's app-server daemon install (~400 MB of binaries the image already
  // ships) and app-server-daemon/ its pid and lock files: neither belongs to a conversation.
  // config.toml is rewritten from scratch at every start (entrypoint.sh), and holds the MCP
  // servers' literal header values; archiving it only persisted those values in object storage.
  // The glob also covers any copy of it, should a CLI version start keeping backups.
  stateExcludes: ['.codex/log', '.codex/tmp', '.codex/.tmp', '.codex/packages', '.codex/app-server-daemon', '.codex/agenthub-active',
    '.codex/config.toml*'],
  attachmentCapabilities: Object.freeze({
    nativeImages: false, localImagePaths: true, mcpImages: true }),
  buildCommand, isResumeCommand, isMissingResume, findTranscript, prepare, readUsage,
  THREAD_ID_FILE,
  credentialPath,
  validCredential: require('./auth-watcher').validCredential,
  // requirements.toml runs fleet-turn-hook.js on UserPromptSubmit, PermissionRequest, Stop and Interrupt.
  turnHooks: true
};
