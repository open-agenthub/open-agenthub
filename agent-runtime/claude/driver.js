'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { notASubcommand, ownArguments } = require('../common/prompt-argument');

const { ruleParts } = require('../common/mcp-names');
const modelEndpoint = require('../common/model-endpoint');
const { writeCredentialFile } = require('../common/credential-install');
const setupToken = require('./setup-token');
const providerAddress = require('./provider-address');
const { sessionSystemPrompt } = require('../common/platform-capabilities');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function prepare(env) {
  // The Workspace reads the TUI's native prediction; enabling its generator avoids a separate
  // model request with different context. An explicit operator setting still takes precedence.
  if ((env.AGENTHUB_MODE || 'interactive').toLowerCase() === 'interactive') {
    env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION ??= '1';
  }
  setupToken.load(env);
  const apiKey = env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_API_KEY;
  if (env.AGENTHUB_STATE_RESTORED === undefined) {
    env.AGENTHUB_STATE_RESTORED = fs.existsSync('/tmp/.state-restored') ? '1' : '0';
  }
  const selected = require('../common/native-checkpoint').resolve(env, path.join(env.HOME || '/home/agent', '.claude'), fs, env.AGENTHUB_CLAUDE_SESSION_ID);
  if (selected) env.AGENTHUB_CLAUDE_SESSION_ID = selected;
  if (env.AGENTHUB_AUTH_MODE === 'customendpoint') {
    // Read before the key leaves the server's environment, which every shell the agent opens
    // inherits; the CLI child gets it as ANTHROPIC_AUTH_TOKEN and nothing else does.
    const childEnv = modelEndpoint.claudeChildEnv(env);
    delete env[modelEndpoint.KEY_ENV];
    providerAddress.remember(childEnv, true);
    return { childEnv };
  }
  const childEnv = {};
  if (apiKey !== undefined) childEnv.ANTHROPIC_API_KEY = apiKey;
  providerAddress.remember(childEnv);
  // The model chosen at create (#461). The CLI reads it on every start, so a resumed conversation
  // keeps it too; the CLI's own /model still switches within the session.
  const model = String(env.AGENTHUB_MODEL_NAME || '').trim();
  if (model) childEnv.ANTHROPIC_MODEL = model;
  if (Object.keys(childEnv).length) return { childEnv };
}

function structuredPolicyList(env, name, label) {
  const raw = env[name];
  if (!raw) return [];
  let values;
  try {
    values = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid Claude ${label} policy JSON.`);
  }
  if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) {
    throw new Error(`Invalid Claude ${label} policy JSON.`);
  }
  return values.map(value => value.trim()).filter(Boolean);
}

function builtInPolicyList(env) {
  const raw = env.AGENTHUB_ALLOWED_TOOLS;
  if (!raw) return [];
  let values;
  try {
    values = JSON.parse(raw);
  } catch {
    // Legacy pods supplied one or more comma-separated entries. Only a single
    // entry can be preserved without reintroducing delimiter injection.
    values = [raw];
  }
  if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) {
    throw new Error('Invalid Claude built-in policy JSON.');
  }
  return values.map(value => value.trim()).filter(Boolean).map(rule => {
    // Native Claude tool selectors are a tool name with an optional, balanced
    // parenthesized pattern. Commas and shell metacharacters are not selectors.
    const nativeSelector = /^[A-Za-z][A-Za-z0-9_-]*(?:\([A-Za-z0-9_./:@%+=* -]+\))?$/;
    if (!nativeSelector.test(rule)) {
      throw new Error(`Invalid Claude built-in policy entry: ${rule}`);
    }
    return rule;
  });
}

function nativeAllowedTools(env) {
  const builtIns = builtInPolicyList(env);
  const mcpRules = structuredPolicyList(env, 'AGENTHUB_ALLOWED_MCP_TOOLS', 'MCP')
    .flatMap(configured => {
      // A rule may name the server as it is configured.
      const parts = ruleParts(configured, env);
      if (parts === false) return [];
      const rule = parts ? `mcp__${parts.server}__${parts.tool}` : configured;
      if (!/^mcp__[A-Za-z0-9_-]+__(?:[A-Za-z0-9_-]+|\*)$/.test(rule)) {
        throw new Error(`Invalid Claude MCP policy entry: ${rule}`);
      }
      return rule;
    });
  const shellRules = structuredPolicyList(env, 'AGENTHUB_ALLOWED_COMMANDS', 'shell')
    .map(command => {
      const tokens = command.split(' ');
      const safeCharacters = /^[A-Za-z0-9_./:@%+=-]+(?: [A-Za-z0-9_./:@%+=-]+)*$/;
      const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;
      if (command.includes(',') || !safeCharacters.test(command)
          || tokens.some(token => assignment.test(token))) {
        throw new Error(`Unsafe Claude shell policy entry: ${command}`);
      }
      return `Bash(${command})`;
    });
  return [...new Set([...builtIns, ...mcpRules, ...shellRules])];
}

function buildCommand(env, allowResume) {
  const mode = (env.AGENTHUB_MODE || 'interactive').toLowerCase();
  const uiMode = (env.AGENTHUB_UI_MODE || 'terminal').toLowerCase();
  const prompt = env.AGENTHUB_PROMPT || '';
  const systemPrompt = sessionSystemPrompt(env);
  let sessionId = env.AGENTHUB_CLAUDE_SESSION_ID || '';
  if (allowResume && env.AGENTHUB_RESUME === '1') {
    try {
      const saved = fs.readFileSync(path.join(env.HOME || '/home/agent', '.claude', 'agenthub-session-id'), 'utf8').trim();
      if (UUID.test(saved)) { sessionId = saved; env.AGENTHUB_CLAUDE_SESSION_ID = saved; }
    } catch {}
  }
  const args = [...providerAddress.args(env, setupToken.inUse())];

  if (env.AGENTHUB_MCP_CONFIG) args.push('--mcp-config', env.AGENTHUB_MCP_CONFIG);
  else if (env.AGENTHUB_HAS_MCP === '1') args.push('--mcp-config', '/secrets/mcp/mcp.json');

  const resuming = allowResume && env.AGENTHUB_RESUME === '1' && sessionId &&
    env.AGENTHUB_STATE_RESTORED === '1';
  if (resuming) {
    args.push('--resume', sessionId);
  } else if (sessionId) {
    args.push('--session-id', sessionId);
  }

  // --append-system-prompt, not --system-prompt: the latter *replaces* Claude Code's own system
  // prompt, taking its tool and environment instructions with it, so a caller adding one line of
  // persona would silently disable the agent. The text is the list of AgentHub's built-in tools
  // this session has, then the owner's own prompt (#585).
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt);

  if (mode === 'interactive' && uiMode === 'chat') {
    // Print mode with streaming JSON on both ends keeps the process alive for
    // multiple turns; --verbose is required for stream-json output with -p.
    args.push('-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--include-partial-messages', '--verbose');
    return { cmd: 'claude', args, pipe: true };
  }

  if (mode !== 'interactive') {
    args.push('-p', '--permission-mode', 'acceptEdits');
    const allowed = nativeAllowedTools(env);
    if (allowed.length) args.push('--allowedTools', allowed.join(','));
    // Last, and behind the separator: nothing after it is read as an option any more.
    args.push('--', prompt);
    return { cmd: 'claude', args };
  }

  // A trailing positional argument is the initial prompt of an *interactive* session: the CLI
  // submits it at startup and then keeps the live REPL, so the session is already working when a
  // person opens its terminal. Verified against 2.1.283 — the request goes out with no keystroke
  // and the input box stays there afterwards. Using -p instead would answer once and exit, and
  // there would be nothing left to take over.
  //
  // Never on a resume: the conversation already holds the task, and re-submitting it would make
  // a resumed session start its work from the top.
  //
  // Measured on 2.1.358: without -p the CLI still runs a subcommand named behind the separator.
  if (prompt && !resuming) args.push('--', notASubcommand(prompt));

  // Set by the entrypoint when the pod has no credential at all; sign-in.sh signs in first and
  // then execs the same command, so the pid server.js tracks is the TUI's.
  if (env.AGENTHUB_CLAUDE_SIGN_IN === '1') {
    return { cmd: 'bash', args: [path.join(__dirname, 'sign-in.sh'), ...args] };
  }
  return { cmd: 'claude', args };
}

function isResumeCommand(command) {
  return ownArguments(command.args).includes('--resume');
}

// Only the CLI's own words ("No conversation found with session ID: …", "No conversation found
// to continue") mean the saved conversation is gone. This used to treat any non-zero exit within
// ten seconds the same way, so an expired login or an unreachable API — the two fastest ways
// for a resume to die — restarted the session fresh and dropped --resume along with the whole
// history, when a plain retry after the person fixed the cause would have kept it.
function isMissingResume(output, exitCode) {
  return exitCode !== 0 && output.includes('No conversation found');
}

// The launch ID finds restored state before the CLI starts; its process record is the
// authority afterwards because /clear changes the ID while keeping the same process.
function findTranscript({ env, home, cwd, fs: fileSystem, pid }) {
  let sessionId = env.AGENTHUB_CLAUDE_SESSION_ID || '';
  if (env.AGENTHUB_RESUME === '1') {
    try {
      const saved = fileSystem.readFileSync(path.join(home, '.claude', 'agenthub-session-id'), 'utf8').trim();
      if (UUID.test(saved)) sessionId = saved;
    } catch {}
  }
  // The running CLI updates its process record on /clear, before the new transcript exists.
  // Looking up this PID avoids adopting a shell-tab conversation or a subagent's newer file.
  if (pid) {
    try {
      const active = JSON.parse(fileSystem.readFileSync(path.join(home, '.claude', 'sessions', pid + '.json'), 'utf8'));
      if (active.pid === pid && active.cwd === cwd && UUID.test(active.sessionId)) {
        if (sessionId && sessionId !== active.sessionId) {
          env.AGENTHUB_CONVERSATION_CLEARED = '1';
          env.AGENTHUB_PREVIOUS_TRANSCRIPT = path.join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), sessionId + '.jsonl');
        }
        sessionId = active.sessionId;
        const marker = path.join(home, '.claude', 'agenthub-session-id');
        let saved;
        try { saved = fileSystem.readFileSync(marker, 'utf8').trim(); } catch {}
        if (saved !== sessionId) fileSystem.writeFileSync(marker, sessionId + '\n');
        env.AGENTHUB_CLAUDE_SESSION_ID = sessionId;
      }
    } catch {}
  }
  if (!sessionId) return null;
  const slug = cwd.replace(/[^A-Za-z0-9]/g, '-');
  const file = path.join(home, '.claude', 'projects', slug, sessionId + '.jsonl');
  if (fileSystem.existsSync(file)) return file;
  return transcriptElsewhere(home, sessionId, fileSystem) || (pid ? file : null);
}

// `claude --resume <id>` finds the conversation in whichever project directory holds it and keeps
// appending there, also when the pod now starts in another directory (verified with 2.1.319).
// Looking only under the current directory's slug, the session agent followed a file that never
// appeared: an autonomous run converted to interactive showed its old turns, "Conversation
// cleared" and nothing after it, while the agent answered every message (#669).
function transcriptElsewhere(home, sessionId, fileSystem) {
  const projects = path.join(home, '.claude', 'projects');
  let found = null, newest = -1;
  try {
    for (const entry of fileSystem.readdirSync(projects)) {
      const candidate = path.join(projects, entry, sessionId + '.jsonl');
      let modified;
      try { modified = fileSystem.statSync(candidate).mtimeMs; } catch { continue; }
      if (modified > newest) { found = candidate; newest = modified; }
    }
  } catch {}
  return found;
}

// The CLI's own words when a plan window is used up, read from the string table of
// @anthropic-ai/claude-code 2.1.285 ("You've hit your limit", "You've hit your usage limit",
// "Usage limit reached", "You're out of extra usage"; the runtime pins 2.1.287). Fallback
// only: with the agenthub-fleet mod alive the session agent ignores these, because the mod
// reports the rate-limit windows themselves (docs/account-limits.md). 2.1.358 names the window:
// "5-hour limit" with a hyphen, "weekly limit", "Opus limit". The reset is read off
// the CLI's own "resets at 3pm" / "resets in 2h" suffix when it prints one.
const RESET_SUFFIX = /resets?\s+(?:at|in)\s+([^.\n\r)]{1,40})/i;
const limitPatterns = [
  { pattern: /You've hit your (?:(?:\w+|\d+-hour) )?(?:usage )?limit/i, resetsAt: (match, text) => resetFromText(text, match.index) },
  { pattern: /\bUsage limit reached\b/, resetsAt: (match, text) => resetFromText(text, match.index) },
  { pattern: /You're out of extra usage/, resetsAt: (match, text) => resetFromText(text, match.index) }
];

// A "resets at 3pm" is in the person's time zone, not the pod's, and "resets in 2h" has no
// anchor the hub could trust; both stay in the matched line for a person to read, and the
// hub applies its default. Only an ISO timestamp in the line is handed over as a time.
function resetFromText(text, from) {
  const window = text.slice(from, from + 300);
  const suffix = RESET_SUFFIX.exec(window);
  if (!suffix) return null;
  return /^\d{4}-\d{2}-\d{2}T/.test(suffix[1].trim()) ? suffix[1].trim() : null;
}

function nativeIdentity({ file }) { return path.basename(file, '.jsonl'); }

module.exports = {
  supportsProviderSwitch: true,
  providerSwitchExitKeys: ['/exit', '\r'],
  nativeIdentity,
  checkpointNativeIdentity: context => require('../common/native-checkpoint').save(
    context.env, path.join(context.env.HOME || '/home/agent', '.claude'), context.fs, nativeIdentity(context)),
  modelCatalog: require('./model-catalog'),
  // Verified on 2.1.318 (docs/design/live-model-switch.md): `/model <id>` switches the running
  // conversation and keeps it. Mid-conversation it first asks "Switch model?" because the history
  // is cached for the old model; the highlighted first answer is "Yes". It takes any id without
  // checking it against the account, so an id the account cannot use fails at the next turn.
  modelSwitch: {
    command: model => '/model ' + model,
    confirm: () => /^\s*(?:⎿\s*)?Set model to /,
    dialogs: [{ screen: /^\s*Switch model\?\s*$/, keys: '\r' }],
    // What prepare() would have put into the CLI's environment had the session started on it. The
    // CLI also saves the switch as its default in ~/.claude/settings.json; the entrypoint rewrites
    // that file at every pod start, and ANTHROPIC_MODEL wins over it at an agent restart (checked
    // on 2.1.318), so the model the hub stores is the one a restart comes back on.
    childEnv: model => { providerAddress.switched(model); return { ANTHROPIC_MODEL: model }; }
  },
  contextClearCommand: '/clear',
  turnHooks: true,
  // A question, login or history picker can also be a numbered menu.
  terminalApprovals: menu => /^yes\b/i.test(menu?.options?.[0]?.label || '') &&
    menu.options.some(option => /^no\b/i.test(option.label)),
  // The pinned interactive CLI cancels a running turn on Escape without firing Stop, and on
  // Ctrl+C, which the Workspace composer's Stop sends (#686): with only Escape counted, Stop and
  // "Working…" stayed after the turn was cancelled, until the next prompt.
  // This only clears presentation; it must never release queued peer messages.
  // Keep the composer's Ctrl+C separate from the Escape used for fleet delivery and Send now.
  stopKeys: ['\x03'],
  isTurnInterrupt: data => data === '\x1b' || data === '\x03',
  fleetNextTurn: false,
  // With a draft or a queued message in its prompt Claude Code 2.1.358 shows a question but leaves the keys to the prompt.
  questionWaitsForPrompt: rows => rows.some(row =>
    /^\s*(?:Send or clear your message to answer|You can answer in a moment)\b/.test(row)),
  slashCommands: require('./slash-commands'),
  modelEvidence: 'transcript',
  name: 'Claude',
  stateDir: '.claude',
  authFilename: '.credentials.json',
  // The CLI's checkout of its plugin marketplace: more than half of a typical state directory,
  // and fetched again on start whenever it is missing — known_marketplaces.json, which stays in
  // the archive, is what tells it to. Installed plugins (plugins/cache) and the skills are
  // kept: nothing was shown to bring back a plugin the user installed, and a skill written in
  // the session exists nowhere else until the library sync has taken it.
  //
  // .claude/backups holds the CLI's copies of ~/.claude.json, which the archive deliberately leaves
  // out: it is rewritten by the entrypoint on every start, so a backup is never read, and the
  // copies carried the approved API key's suffix (#313) into every uploaded archive.
  stateExcludes: ['.claude/plugins/marketplaces', '.claude/backups'],
  limitPatterns,
  attachmentCapabilities: Object.freeze({
    nativeImages: false, localImagePaths: true, mcpImages: true }),
  buildCommand,
  isResumeCommand,
  isMissingResume,
  findTranscript,
  // A file name is the session id. The same id in another project directory is the same
  // conversation, found where the CLI actually writes it; a session the earlier lookup had
  // pointed at an unwritten path must not get a second "Conversation cleared" for it (#669).
  sameTranscriptConversation: (previous, next) => path.basename(previous) === path.basename(next),
  prepare,
  // Same shape check the watcher applies before uploading, so a swap never installs a file the
  // watcher would then refuse to back up.
  validCredential: body => setupToken.parse(body) !== null || require('./auth-watcher').validCredential(body),
  installCredential(env, body, target, fileSystem = fs) {
    const token = setupToken.parse(body);
    setupToken.use(token, env, fileSystem);
    if (!token) writeCredentialFile(target, body, fileSystem);
  },
  // A renewed login belongs to another account than the token, and would end up in front of it.
  takesLiveReload: (env, body) => !setupToken.active(env) && setupToken.parse(body) === null,
  startEnv: setupToken.startEnv,
  secretValues: setupToken.secretValues,
  createAccountWatch: setupToken.createWatch,
  // Verified with 2.1.287: a running CLI keys its token cache on the file's mtime and sends the
  // next request with a file swapped in by rename, without a 401 first (issue #116).
  reloadsCredentialLive: true
};
