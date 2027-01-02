'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sha256, writeCredentialFile } = require('../common/credential-install');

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
    // Outside the state directory, which is archived. `pending` waits for the next start. `imported` says what OpenClaw had
    // right after an import, which accounts it did not take, and in `known` which files of the hub its sign-in comes from.
    pending: path.join(env.AGENTHUB_OPENCLAW_SIGN_IN_DIR || '/tmp/agenthub-openclaw-sign-in', 'pending.json'),
    imported: path.join(env.AGENTHUB_OPENCLAW_SIGN_IN_DIR || '/tmp/agenthub-openclaw-sign-in', 'imported.json')
  };
}

function validStore(value) {
  return value !== null && !Array.isArray(value) && typeof value === 'object' &&
    value.profiles !== null && !Array.isArray(value.profiles) &&
    typeof value.profiles === 'object' &&
    Object.keys(value.profiles).length > 0;
}

/** The message of JSON.parse quotes the text, and here that is a token. */
function parse(text) {
  try { return JSON.parse(text); } catch { throw new Error('The sign-in is not valid JSON'); }
}

const readJson = file => { try { return parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
// Of the accounts alone and in any order: OpenClaw, the hub and this file need not write them alike.
const digest = store => sha256(Buffer.from(JSON.stringify(sorted(store.profiles))));
const MAX_KNOWN = 32;

// Doctor itself renews a sign-in that has expired, so "imported" does not mean "the same as before".
const renewed = (given, own) => ['access', 'refresh', 'token', 'key'].some(field => own[field] !== given[field]);
const fresher = (own, given) => own?.type === 'oauth' && own.provider === given.provider && own.expires > given.expires &&
  ['accountId', 'email'].every(field => !own[field] || !given[field] || own[field] === given[field]);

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
    const store = row ? parse(row.value_json) : null;
    return validStore(store) ? store : null;
  } finally {
    db.close();
  }
}

/**
 * Writes a sign-in that OpenClaw has renewed, or a new one, into the file the hub gets. True when that changed it. Nothing is
 * ever replaced by nothing, and accounts that OpenClaw did not take stay as the hub knows them.
 */
function exportStore(env = process.env) {
  const { authFile, imported, pending } = resolvePaths(env);
  // A new sign-in waits for the next start: what OpenClaw has is the one it replaces.
  if (!env.OPENCLAW_AUTH_FILE || fs.existsSync(pending)) return false;
  const store = readStore(env);
  if (!store) return false;
  const start = readJson(imported);
  if (start?.digest === digest(store)) return false;
  const before = readJson(authFile);
  const merged = { ...store, profiles: { ...start?.leftOut, ...store.profiles } };
  // OpenClaw keeps the order of the accounts somewhere else.
  if (before?.order && !merged.order) merged.order = before.order;
  if (before && JSON.stringify(before) === JSON.stringify(merged)) return false;
  // Before the file itself: the watcher can send it at any moment.
  const known = [...start?.known ?? [], digest(merged)].slice(-MAX_KNOWN);
  writeCredentialFile(imported, JSON.stringify({ ...start, known }));
  writeCredentialFile(authFile, JSON.stringify(merged, null, 2) + '\n');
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

function clean(env = process.env) { removeCopies(env); removeShared(env); }

/** Keeps a sign-in for the next start of OpenClaw. It must not be running while it is imported. */
function leaveForStart(body, env = process.env) {
  if (!validStore(parse(body.toString('utf8')))) throw new Error('OpenClaw auth-profiles.json is missing a non-empty profiles object');
  writeCredentialFile(resolvePaths(env).pending, body);
}

const waiting = (env = process.env) => fs.existsSync(resolvePaths(env).pending);

/**
 * At the start of a container: the sign-in of the secret, and then no trace of any other. A container that ended without a
 * word, out of memory for example, leaves OpenClaw's database in the pod. A token renewed in its last seconds is only
 * there, and the one in the secret may be worthless by then. It counts if it is valid longer, but only if it comes from
 * the very file that is in the secret. Two accounts can have the same id, "openai:default": after a change of the account the
 * old one would otherwise come back, and the watcher would write it over the new one in the hub.
 */
function prepare(secret, env = process.env) {
  const { authFile, imported, pending } = resolvePaths(env);
  let left = null;
  try { left = readStore(env); } catch { /* then the secret is all there is */ }
  let known = readJson(imported)?.known ?? [];
  // An import that was cut off has removed the database already.
  const waited = readJson(pending);
  if (!left && waited?.newer) { left = waited; known = waited.known ?? []; }
  fs.rmSync(path.dirname(pending), { recursive: true, force: true });
  clean(env);
  if (!secret || !fs.existsSync(secret)) return;
  let body = fs.readFileSync(secret), store = parse(body.toString('utf8'));
  // A mounted secret follows a change of the account with a delay. Then it still is the one from before, and the new one waits.
  if (validStore(store) && known.includes(digest(store)) && validStore(waited) && !waited.newer && !known.includes(digest(waited))) {
    store = waited;
    body = Buffer.from(JSON.stringify(waited));
  }
  const origin = validStore(store) ? digest(store) : '';
  let newer = false;
  for (const [id, profile] of Object.entries(validStore(store) ? store.profiles : {})) {
    if (!known.includes(origin) || !fresher(left?.profiles?.[id], profile)) continue;
    store.profiles[id] = left.profiles[id];
    newer = true;
  }
  // The file is what the hub has. The watcher sends what differs from it, so a newer one is written after the import.
  writeCredentialFile(authFile, body);
  leaveForStart(newer ? Buffer.from(JSON.stringify({ ...store, newer, known })) : body, env);
}

/** Runs doctor in a process group of its own and ends all of it: a child that goes on would write into the next try. */
function runDoctor(env, timeout = IMPORT_MS) {
  return new Promise(resolve => {
    const child = spawn('openclaw', ['doctor', '--fix', '--non-interactive'], { env, detached: true, stdio: 'ignore' });
    let late = false;
    const end = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* all of it has ended */ } };
    const stopped = () => { end(); removeCopies(env); process.exit(130); };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const signal of signals) process.once(signal, stopped);
    const timer = setTimeout(() => { late = true; end(); }, timeout);
    const done = code => {
      clearTimeout(timer);
      end();
      for (const signal of signals) process.removeListener(signal, stopped);
      resolve({ code, late });
    };
    child.on('error', () => done(null));
    child.on('exit', done);
  });
}

/** Resolves to the number of accounts OpenClaw did not take. Rejects when it took none. */
async function importPending(env = process.env, { run = runDoctor } = {}) {
  const { agentDir, imported, pending } = resolvePaths(env);
  const { newer, known: before, ...given } = parse(fs.readFileSync(pending, 'utf8'));
  const known = before ?? [digest(given)];
  const wanted = Object.entries(given.profiles);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-sign-in-'));
  try {
    // OpenClaw never replaces a sign-in it has, so the one of another account would stay.
    clean(env);
    // Before doctor: it can renew the sign-in, and the container can end right then.
    writeCredentialFile(imported, JSON.stringify({ known }));
    fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    writeCredentialFile(path.join(agentDir, 'auth-profiles.json'), JSON.stringify(given));
    // A configuration of its own, so that the session's is not rewritten. With an OpenAI sign-in doctor would otherwise
    // download the Codex plugin, and wait 70 seconds where the registry cannot be reached.
    const config = path.join(scratch, 'openclaw.json');
    fs.writeFileSync(config, JSON.stringify({ plugins: { entries: { codex: { enabled: false } } } }), { mode: 0o600 });
    const { code, late } = await run({ ...env, OPENCLAW_CONFIG_PATH: config, npm_config_fetch_retries: '0' });
    const store = readStore(env);
    const leftOut = wanted.filter(([id]) => !store?.profiles[id]);
    if (late || leftOut.length === wanted.length) throw new Error(late ? 'it took too long' : code === null ? 'openclaw could not be started' : `doctor ended with code ${code}`);
    // Without a digest the watcher sends what OpenClaw has: the hub does not know a newer one yet.
    const news = newer || wanted.some(([id, profile]) => store.profiles[id] && renewed(profile, store.profiles[id]));
    writeCredentialFile(imported, JSON.stringify({ digest: news ? '' : digest(store), leftOut: Object.fromEntries(leftOut), known }));
    fs.rmSync(pending, { force: true });
    return leftOut.length;
  } catch (error) {
    // The next try starts with an empty database. A token that was renewed before the failure is the only good one.
    let store = null;
    try { store = readStore(env); } catch { /* nothing to keep */ }
    const kept = wanted.filter(([id, profile]) => fresher(store?.profiles[id], profile));
    if (kept.length) writeCredentialFile(pending, JSON.stringify({ ...given, profiles: { ...given.profiles, ...Object.fromEntries(kept.map(([id]) => [id, store.profiles[id]])) }, newer: true, known }));
    throw error;
  } finally {
    removeCopies(env);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** The provider of the first account: a session works with one. */
function provider(env = process.env) {
  const store = readStore(env);
  return store ? String(Object.values(store.profiles)[0].provider || '') : '';
}

async function main(command, file) {
  if (command === 'export') return void exportStore();
  if (command === 'provider') return void process.stdout.write(provider());
  if (command === 'prepare') return prepare(file);
  if (command !== 'import') throw new Error('Usage: sign-in.js <import|export|provider|prepare [secret]>');
  try {
    const leftOut = await importPending();
    // No names: an account's can be an email address.
    if (leftOut) console.error(`[openclaw] OpenClaw did not take ${leftOut} of the saved accounts. They stay saved in AgentHub.`);
  } catch (error) {
    throw new Error(`The saved sign-in could not be handed to OpenClaw: ${error.message}. Pause and resume the session to try again, or sign in again in Settings.`);
  }
}

if (require.main === module) main(process.argv[2], process.argv[3]).catch(error => { console.error('[openclaw] ' + error.message); process.exit(1); });

module.exports = { clean, exportStore, importPending, leaveForStart, prepare, provider, readStore, removeCopies, resolvePaths, runDoctor, validStore, waiting };
