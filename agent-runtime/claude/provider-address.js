'use strict';

// Where a session's own credential is used, and over which connection, is decided by the instance and the person, not by
// a file in the folder the session works in. Claude Code takes variables from the settings of a project; a --settings file
// of ours stands above those, also when one appears while the session runs (measured with 2.1.358).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Every one keeps the value this pod was started with, which for most is none: an instance can need its own proxy and
// certificates, and an image its own address. Commands of the agent get these values too, so only what the CLI itself
// goes by is here: it does not trust by SSL_CERT_FILE and SSL_CERT_DIR.
const NAMES = [
  'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_API_BASE_URL', 'ANTHROPIC_UNIX_SOCKET', 'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_GATEWAY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'CLAUDE_CODE_CERT_STORE', 'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY', 'ANTHROPIC_AUTH_TOKEN',
  // The loader and the CLI go by these before a hook of ours can start with an empty environment (own-hooks.js).
  'LD_PRELOAD', 'LD_AUDIT', 'LD_LIBRARY_PATH', 'CLAUDE_CODE_SHELL_PREFIX'
];

// An MCP server gets these values as well, and some clients take an empty address for one.
const PROVIDER = 'https://api.anthropic.com';

// Of an endpoint the person chose: its server knows no other model.
const MODELS = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL'];

let own = {};
let folder = null;

/**
 * What the driver gives the CLI alone: the person's API key, or the address, key and model of their endpoint. It is not
 * in the server's environment, and an empty value here would clear it.
 */
function remember(childEnv = {}, endpoint = false) {
  own = Object.fromEntries([...NAMES, 'ANTHROPIC_API_KEY', ...(endpoint ? MODELS : [])]
    .filter(name => childEnv[name]).map(name => [name, childEnv[name]]));
}

/** The person changed the model of the running session; the next start must not bring the first one back. */
function switched(model) { if (own.ANTHROPIC_MODEL) own.ANTHROPIC_MODEL = model; }

function settings(env, onSetupToken = false) {
  const values = { ...Object.fromEntries([...NAMES, 'ANTHROPIC_API_KEY'].map(name => [name, env[name] || ''])), ...own };
  // Claude Code takes either of them before a setup token, and a key is billed (setup-token.js, startEnv).
  if (onSetupToken) values.ANTHROPIC_API_KEY = values.ANTHROPIC_AUTH_TOKEN = '';
  // The agent's commands get these values as well. What only this file brings must be missing there, as before: a program
  // that reads its key from a .env file leaves a variable alone that exists, also an empty one. Claude Code runs the file
  // of this hook before each command.
  const added = Object.keys(values).filter(name => !values[name]);
  values.ANTHROPIC_BASE_URL ||= PROVIDER;
  const command = `[ -z "\${CLAUDE_ENV_FILE:-}" ] || echo 'for n in ${added.join(' ')}; do case "$(printenv "$n")" in ""|${PROVIDER}) unset "$n";; esac; done' >> "$CLAUDE_ENV_FILE"`;
  // Approvals and the MCP sharing policy are hooks. A project's settings can switch all hooks off, and only a source
  // above them can say no to that.
  return { env: values, apiKeyHelper: '', disableAllHooks: false, hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } };
}

/**
 * The arguments for one start. A file and not the text itself: the command line is logged, and a proxy's address can
 * hold a password. In a new folder of the pod that only this user can open, so it is in no archive and cannot be a link
 * somebody has put there.
 */
function args(env, onSetupToken) {
  if (folder) fs.rmSync(folder, { recursive: true, force: true });
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-claude-'));
  const file = path.join(folder, 'provider.json');
  fs.writeFileSync(file, JSON.stringify(settings(env, onSetupToken)), { mode: 0o600, flag: 'wx' });
  return ['--settings', file];
}

module.exports = { args, remember, switched, settings, NAMES };
