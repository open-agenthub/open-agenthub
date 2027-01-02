'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { baselineFile, sha256, writeBaselineHash, writeCredentialFile } = require('../common/credential-install');

/**
 * Hands a saved sign-in to OpenClaw and reads a renewed one back (docs/openclaw-sign-in.md).
 *
 * In goes the JSON file OpenClaw itself imports with `doctor --fix`. There is no command for a sign-in with a subscription,
 * and OpenClaw refuses a database that somebody else has made. Out comes one row of its shared database, read-only: no
 * command gives the tokens of a renewed sign-in out.
 */
const TABLE = 'config_machine_state';
const ROW = 'authProfiles.store';
const IMPORT_MS = 180_000;

function resolvePaths(env = process.env) {
  const stateDir = env.OPENCLAW_STATE_DIR || path.join(env.HOME || '', '.openclaw');
  const agentId = env.AGENTHUB_OPENCLAW_AGENT_ID || 'main';
  return {
    stateDir, agentId,
    agentDir: env.OPENCLAW_AGENT_DIR || path.join(stateDir, 'agents', agentId, 'agent'),
    authFile: env.OPENCLAW_AUTH_FILE || path.join(stateDir, 'auth-profiles.json'),
    shared: path.join(stateDir, 'state', 'openclaw.sqlite'),
    // Outside the state directory, which is archived.
    pending: env.AGENTHUB_OPENCLAW_PENDING_SIGN_IN || '/tmp/agenthub-openclaw-sign-in.json'
  };
}

function validStore(value) {
  return value !== null && !Array.isArray(value) && typeof value === 'object' &&
    value.profiles !== null && !Array.isArray(value.profiles) &&
    typeof value.profiles === 'object' &&
    Object.keys(value.profiles).length > 0;
}

/**
 * The sign-ins OpenClaw has now. Null when it has none. Throws when the database does not look as expected: a caller must
 * not take that for "signed out".
 */
function readStore(env = process.env) {
  const { shared } = resolvePaths(env);
  if (!fs.existsSync(shared)) return null;
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(shared, { readOnly: true });
  try {
    const columns = db.prepare(`PRAGMA table_info(${TABLE})`).all().map(column => column.name);
    if (!columns.includes('state_key') || !columns.includes('value_json')) throw new Error('OpenClaw keeps its sign-ins in another place');
    const row = db.prepare(`SELECT value_json FROM ${TABLE} WHERE state_key = ?`).get(ROW);
    const store = row ? JSON.parse(row.value_json) : null;
    return validStore(store) ? store : null;
  } finally {
    db.close();
  }
}

/** Writes what OpenClaw has into the file the hub gets. True when that changed it. Nothing is ever replaced by nothing. */
function exportStore(env = process.env) {
  const { authFile, pending } = resolvePaths(env);
  // A new sign-in waits for the next start: what OpenClaw has is the one it replaces.
  if (!env.OPENCLAW_AUTH_FILE || fs.existsSync(pending)) return false;
  const store = readStore(env);
  if (!store) return false;
  let before = '';
  try { before = fs.readFileSync(authFile, 'utf8'); } catch { /* the first one */ }
  // OpenClaw keeps the order of the accounts somewhere else.
  try { const { order } = JSON.parse(before); if (order && !store.order) store.order = order; } catch { /* no file */ }
  const body = JSON.stringify(store, null, 2) + '\n';
  if (before === body) return false;
  writeCredentialFile(authFile, body);
  return true;
}

/** OpenClaw keeps the file it has imported under another name, in plain text, beside the conversations. */
function removeCopies(env = process.env) {
  const agents = path.join(resolvePaths(env).stateDir, 'agents');
  let ids = [];
  try { ids = fs.readdirSync(agents); } catch { return; }
  for (const id of ids) {
    const dir = path.join(agents, id, 'agent');
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) if (/^auth(?:-profiles|-state)?\.json/.test(name)) fs.rmSync(path.join(dir, name), { force: true });
  }
}

/**
 * Everything that holds a sign-in. Both folders or none: client/credentials.sqlite remembers the shared database it belongs
 * to, and next to another one OpenClaw does not work at all. The conversations are not in either.
 */
function removeShared(env = process.env) {
  for (const name of ['state', 'client']) fs.rmSync(path.join(resolvePaths(env).stateDir, name), { recursive: true, force: true });
}

/** Keeps a sign-in for the next start of OpenClaw. It must not be running while it is imported. */
function leaveForStart(body, env = process.env) {
  if (!validStore(JSON.parse(body.toString('utf8')))) throw new Error('OpenClaw auth-profiles.json is missing a non-empty profiles object');
  writeCredentialFile(resolvePaths(env).pending, body);
}

const waiting = (env = process.env) => fs.existsSync(resolvePaths(env).pending);

function importPending(env = process.env, { run = spawnSync } = {}) {
  const { agentDir, authFile, pending } = resolvePaths(env);
  const body = fs.readFileSync(pending);
  const wanted = Object.keys(JSON.parse(body.toString('utf8')).profiles);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-sign-in-'));
  let failure = '';
  try {
    // OpenClaw never replaces a sign-in it has, so the one of another account would stay.
    removeCopies(env);
    removeShared(env);
    fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    writeCredentialFile(path.join(agentDir, 'auth-profiles.json'), body);
    // A configuration of its own, so that the session's is not rewritten. With an OpenAI sign-in doctor would otherwise
    // download the Codex plugin, and wait 70 seconds where the registry cannot be reached.
    const config = path.join(scratch, 'openclaw.json');
    fs.writeFileSync(config, JSON.stringify({ plugins: { entries: { codex: { enabled: false } } } }), { mode: 0o600 });
    const result = run('openclaw', ['doctor', '--fix', '--non-interactive'], {
      env: { ...env, OPENCLAW_CONFIG_PATH: config, npm_config_fetch_retries: '0' }, encoding: 'utf8', timeout: IMPORT_MS, stdio: ['ignore', 'pipe', 'pipe']
    });
    const store = readStore(env);
    const missing = wanted.filter(id => !store?.profiles[id]);
    if (missing.length) failure = result.error?.code === 'ETIMEDOUT' ? 'it took too long' : `doctor ended with code ${result.status}`;
  } catch (error) {
    failure = error.message;
  } finally {
    removeCopies(env);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  if (failure) throw new Error(failure);
  fs.rmSync(pending, { force: true });
  exportStore(env);
  // The hub has this sign-in; only a renewed one is news to it.
  writeBaselineHash(baselineFile(env), sha256(fs.readFileSync(authFile)));
}

/** The provider of the first account: a session works with one. */
function provider(env = process.env) {
  const store = readStore(env);
  return store ? String(Object.values(store.profiles)[0].provider || '') : '';
}

function main(command) {
  if (command === 'export') return void exportStore();
  if (command === 'provider') return void process.stdout.write(provider());
  if (command === 'clean') { removeCopies(); removeShared(); return; }
  if (command === 'import') {
    try { importPending(); } catch (error) {
      // No text of OpenClaw here: it can quote the file.
      console.error(`[openclaw] The saved sign-in could not be handed to OpenClaw: ${error.message}. Pause and resume the session to try again, or sign in again in Settings.`);
      process.exit(1);
    }
    return;
  }
  console.error('Usage: sign-in.js <import|export|provider|clean>');
  process.exit(1);
}

if (require.main === module) main(process.argv[2]);

module.exports = { exportStore, importPending, leaveForStart, provider, readStore, removeCopies, removeShared, resolvePaths, validStore, waiting };
