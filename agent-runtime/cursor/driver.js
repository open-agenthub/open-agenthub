'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { notASubcommand, ownArguments } = require('../common/prompt-argument');

function prepare(env) {
  if (env.AGENTHUB_STATE_RESTORED === undefined) {
    env.AGENTHUB_STATE_RESTORED = fs.existsSync('/tmp/.state-restored') ? '1' : '0';
  }

  // CURSOR_API_KEY is the supported auth path for all modes (no `agent login --with-api-key`).
  // Scrub it from the long-lived server/shell env and pass it only to the agent child.
  const apiKey = env.CURSOR_API_KEY;
  delete env.CURSOR_API_KEY;
  if (apiKey) return { childEnv: { CURSOR_API_KEY: apiKey } };
  return undefined;
}

function sessionId(env) {
  return env.AGENTHUB_CURSOR_SESSION_ID || env.AGENTHUB_CLAUDE_SESSION_ID || '';
}

// The model chosen at create (#461). Before the variadic prompt, like every other option.
function modelArgs(env) {
  const model = String(env.AGENTHUB_MODEL_NAME || '').trim();
  return model ? ['--model', model] : [];
}

// A project's .cursor/cli.json would replace the allow list of the session, not add to it (docs/cursor-permissions.md).
// The CLI does not list this option, and an unknown one ends the start: the image build checks that it is there.
const { beforeStart } = require('./project-permissions');
const OWN_PERMISSIONS = '--disable-project-configs';

/** Also for a start of the CLI alone, after a change of the account for example: a pull can have brought a file since. */
// `trial`: the command is only looked at, not started (prompt-argument.js). A file renamed then would be one the start says nothing about.
function buildCommand(env, allowResume, { trial = false } = {}) {
  const { notice, problem } = trial ? {} : beforeStart(env);
  if (problem) return { cmd: 'bash', args: ['-c', 'echo "$1" >&2; exit 1', 'agent', problem] };
  return { ...command(env, allowResume), ...(notice ? { notice } : {}) };
}

function command(env, allowResume) {
  const mode = (env.AGENTHUB_MODE || 'interactive').toLowerCase();
  const prompt = env.AGENTHUB_PROMPT || '';
  const chatId = sessionId(env);
  // A generation-zero resume uses the UUID the hub stored when it created this session.
  // An absent or damaged pointer must never select the initial prompt branch.
  if (allowResume && env.AGENTHUB_REQUIRE_NATIVE_RESUME === '1' &&
      (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(chatId) ||
       (env.AGENTHUB_NATIVE_SESSION_ID && env.AGENTHUB_NATIVE_SESSION_ID !== chatId)))
    throw new Error('The saved chat ID is missing or invalid. Check the saved conversation before resuming.');
  const restoredResume = allowResume && env.AGENTHUB_RESUME === '1' &&
    env.AGENTHUB_STATE_RESTORED === '1' && chatId;

  if (mode === 'interactive') {
    // --trust first, and before the positional: `[prompt...]` is variadic and swallows every
    // remaining argument. Without it the TUI stops on its workspace-trust question, so a session
    // created with a task would sit on a dialog instead of working — the non-interactive branch
    // below has passed it for the same reason since it was written.
    const args = ['--trust', '--disable-auto-update', OWN_PERMISSIONS, ...modelArgs(env)];
    if (restoredResume) args.push('--resume', chatId);
    // `agent [options] [prompt...]` — the CLI documents the positional as the agent's initial
    // prompt and stays interactive with it, so a session created by an API arrives with its task
    // under way. Not on a resume, where the chat already holds it.
    // Measured on 2026.12.29: the CLI still runs a subcommand named behind the separator.
    if (prompt && !restoredResume) args.push('--', notASubcommand(prompt));
    // Subscription login must run in the session PTY, then exec into the TUI
    // (entrypoint only sets the flag; mirrors Codex device-login.sh).
    if (env.AGENTHUB_CURSOR_LOGIN === '1') {
      return { cmd: 'bash', args: [path.join(__dirname, 'login.sh'), ...args] };
    }
    return { cmd: 'agent', args };
  }

  // `--force` is documented by the CLI as "Force allow commands unless explicitly denied", which
  // is auto-approve and nothing else — so it belongs to the flag, not to the mode. It used to be
  // unconditional, which meant switching auto-approve off on an unattended Cursor session changed
  // nothing at all: the agent kept running everything the deny list did not name. Without it the
  // session is held to `approvalMode: allowlist` and the policy's allow entries, and a call outside
  // them has nobody to approve it in a -p run.
  // The CLI otherwise schedules a background installer against its image-owned files.
  const args = ['-p', '--disable-auto-update', OWN_PERMISSIONS];
  if (env.AGENTHUB_AUTO_APPROVE === '1') args.push('--force');
  args.push('--trust');
  args.push(...modelArgs(env));
  if (restoredResume) args.push('--resume', chatId);
  args.push('--', notASubcommand(prompt));
  return { cmd: 'agent', args };
}

function isResumeCommand(command) {
  if (!command || !Array.isArray(command.args)) return false;
  const args = ownArguments(command.args);
  // Both forms are matched by looking for --resume and its value rather than by argument count:
  // the interactive command now also carries --trust and may carry an initial prompt, and a
  // position-counting check would call a resumed session fresh and silently restart its work.
  if (command.cmd !== 'bash' && command.cmd !== 'agent') return false;
  if (command.cmd === 'bash' && args[0] !== path.join(__dirname, 'login.sh')) return false;
  const index = args.indexOf('--resume');
  return index >= 0 && typeof args[index + 1] === 'string' &&
    args[index + 1].length > 0;
}

function isMissingResume(output, exitCode) {
  if (exitCode === 0 || typeof output !== 'string') return false;
  return /no conversation found/i.test(output) ||
    /chat not found/i.test(output) ||
    /no (?:saved )?(?:session|conversation|chat) (?:found|with id)/i.test(output);
}

// The canonical copy under CURSOR_CONFIG_DIR that the entrypoint symlinks the CLI's own path to.
function credentialPath(env) {
  return env.CURSOR_AUTH_FILE || null;
}

// Unverified, deliberately narrow. The
// 2026.10.01 package was unpacked and holds no usage-limit sentence of its own beyond
// `budget_exceeded` for a run's dollar budget, so whatever a terminal shows at the limit is
// the API's text printed verbatim. These are the sentences the other providers print and the
// one code the CLI has; nothing matches a bare "rate limit" (docs/account-limits.md).
const limitPatterns = [
  { pattern: /You've hit your (?:\w+ )?(?:usage )?limit/i },
  { pattern: /\busage limit (?:reached|exceeded)\b/i },
  { pattern: /\bbudget_exceeded\b/ }
];

module.exports = {
  modelCatalog: require('./model-catalog'),
  slashCommands: require('./slash-commands'),
  // authFilename: CLI file store (AGENT_CLI_CREDENTIAL_STORE=file, domain "cursor")
  // writes auth.json — confirmed from CLI package 2026.07.23-e383d2b source.
  name: 'Cursor', stateDir: '.cursor', authFilename: 'auth.json',
  // mcp.json is rewritten at every start (the shared entrypoint always enables the files server,
  // so entrypoint.sh always writes it), and holds the MCP servers' literal header values;
  // archiving it only persisted those values in object storage. The glob also covers any copy.
  stateExcludes: ['.cursor/mcp.json*'],
  limitPatterns,
  attachmentCapabilities: Object.freeze({
    nativeImages: false, localImagePaths: true, mcpImages: true }),
  buildCommand, isResumeCommand, isMissingResume, prepare,
  credentialPath,
  validCredential: require('./auth-watcher').validCredential
};
