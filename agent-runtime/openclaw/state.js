'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { plain } = require('../common/mcp-entries');
const { resolvePaths } = require('./sign-in');

/**
 * What of ~/.openclaw is saved (docs/openclaw-state.md). A list of what goes in, and not of what stays out as for the other
 * agents: OpenClaw keeps conversations and sign-ins side by side in databases, and a later version can add a place for
 * either. A name on neither list is not saved and is named in the log, so that we notice it.
 */
const SAVED = [/^openclaw\.json$/, /^workspace(?:-[^/]+)?$/, /^workspace-attestations$/, /^(?:skills|plugin-skills|extensions|npm|hooks|memory|media)$/];
const LEFT_OUT = [
  /^(?:state|client|credentials|identity|devices)$/, /^auth-profiles\.json/, // sign-ins
  /^exec-approvals\.json/, /^openclaw\.json\./, /^config-journal-fingerprint\.key$/, // written anew by every start, or copies that can hold values
  /^(?:control|logs|tmp|cache|locks|backups|completions|session-sqlite-migration-runs)$/, /^\./
];
const AGENT_SAVED = [/^sessions$/];
const AGENT_LEFT_OUT = [/^agent$/, /^session-sqlite-import-archive$/];
const DATABASE = 'openclaw-agent.sqlite';
const UNREADABLE = DATABASE + '.unreadable';
const STORE_LEFT_OUT = [/^openclaw-agent\.sqlite(?:-wal|-shm|-journal|\.trajectories|\.unreadable(?:-wal)?|\..*\.bak)?$/, /^auth/, /^models\.json$/, /^\./];
// For sign-ins of one agent alone. They have been empty in every run, but this file is the one that is saved.
const SIGN_IN_TABLES = ['auth_profile_store', 'auth_profile_state'];

const list = dir => { try { return fs.readdirSync(dir).sort(); } catch { return []; } };
const on = (rules, name) => rules.some(rule => rule.test(name));

const SQLITE_FULL = 13;
/** Room for the copy and, if it has to be made twice, for the second one, before a large file is half written. */
function needRoom(from, dir, statfs = fs.statfsSync) {
  const size = ['', '-wal'].reduce((sum, suffix) => sum + (fs.statSync(from + suffix, { throwIfNoEntry: false })?.size ?? 0), 0);
  const { bavail, bsize } = statfs(dir);
  if (bavail * bsize < 2 * size) throw new Error(`not enough space in /tmp for a copy of the conversations (${Math.ceil(2 * size / 2 ** 20)} MB needed, ${Math.floor(bavail * bsize / 2 ** 20)} MB free)`);
}

/** A consistent copy while OpenClaw writes, without free pages: nothing deleted is left in it. Throws if a sign-in would be. */
function copyDatabase(from, to) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  needRoom(from, path.dirname(to));
  const copy = (source, target) => {
    const db = new DatabaseSync(source, { readOnly: true, timeout: 10_000 });
    try { db.prepare('VACUUM INTO ?').run(target); } catch (error) {
      throw error.errcode === SQLITE_FULL ? new Error('not enough space in /tmp for a copy of the conversations') : error;
    } finally { db.close(); }
    fs.chmodSync(target, 0o600);
  };
  const rows = file => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name).filter(name => SIGN_IN_TABLES.includes(name));
      return tables.filter(name => db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get());
    } finally { db.close(); }
  };
  copy(from, to);
  const held = rows(to);
  if (!held.length) return;
  const raw = to + '.raw';
  fs.renameSync(to, raw);
  try {
    const db = new DatabaseSync(raw);
    try { for (const name of held) db.exec(`DELETE FROM ${name}`); } finally { db.close(); }
    copy(raw, to);
  } finally { for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(raw + suffix, { force: true }); }
  if (rows(to).length) { fs.rmSync(to, { force: true }); throw new Error('a sign-in could not be removed from the copy'); }
}

/**
 * Puts the copies of the databases under `staged` and returns what else is saved, as paths below the home directory.
 * `unknown` are the names on neither list.
 */
function stage(staged, env = process.env) {
  const { stateDir } = resolvePaths(env), root = path.basename(stateDir);
  const names = [], unknown = [];
  for (const name of list(stateDir)) {
    if (on(SAVED, name)) names.push(path.join(root, name));
    else if (name !== 'agents' && !on(LEFT_OUT, name)) unknown.push(name);
  }
  for (const id of list(path.join(stateDir, 'agents'))) {
    const dir = path.join(stateDir, 'agents', id), at = path.join(root, 'agents', id);
    for (const name of list(dir)) {
      if (on(AGENT_SAVED, name)) names.push(path.join(at, name));
      else if (!on(AGENT_LEFT_OUT, name)) unknown.push(path.join('agents', id, name));
    }
    for (const name of list(path.join(dir, 'agent'))) if (!on(STORE_LEFT_OUT, name)) unknown.push(path.join('agents', id, 'agent', name));
    const database = path.join(dir, 'agent', DATABASE);
    if (fs.existsSync(database)) copyDatabase(database, path.join(staged, at, 'agent', DATABASE));
  }
  fs.mkdirSync(path.join(staged, root), { recursive: true, mode: 0o700 });
  return { names, unknown };
}

/**
 * A container that ends without a word starts again in the same pod, and the databases there are newer than the saved ones.
 * Unpacked over them, the saved ones would meet a -wal file that belongs to others. So they step aside first, and come
 * back afterwards if they can be read. One that cannot is kept beside it, the last one only: somebody may still save a
 * conversation from it.
 */
function aside(env = process.env) {
  const { stateDir } = resolvePaths(env), moved = [];
  for (const id of list(path.join(stateDir, 'agents'))) {
    const dir = path.join(stateDir, 'agents', id, 'agent');
    // From a start that was cut off in between: then what lies in its place is only the saved one.
    const there = fs.existsSync(path.join(stateDir, '.agenthub-aside', id, DATABASE));
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const file = path.join(dir, DATABASE + suffix);
      if (!fs.existsSync(file)) continue;
      if (there) { fs.rmSync(file); continue; }
      const to = path.join(stateDir, '.agenthub-aside', id, DATABASE + suffix);
      fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
      fs.renameSync(file, to);
      moved.push(to);
    }
  }
  return moved;
}

function back(env = process.env) {
  const { stateDir } = resolvePaths(env), from = path.join(stateDir, '.agenthub-aside'), kept = [], unreadable = [];
  for (const id of list(from)) {
    const file = path.join(from, id, DATABASE), dir = path.join(stateDir, 'agents', id, 'agent');
    let good = false;
    try {
      const db = new (require('node:sqlite').DatabaseSync)(file, { timeout: 10_000 }); // takes in its -wal
      try { good = db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok' && db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n > 0; } finally { db.close(); }
    } catch { /* then the saved one */ }
    if (!fs.existsSync(file)) continue;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!good) {
      for (const suffix of ['', '-wal']) {
        fs.rmSync(path.join(dir, UNREADABLE + suffix), { force: true });
        if (fs.existsSync(file + suffix)) fs.renameSync(file + suffix, path.join(dir, UNREADABLE + suffix));
      }
      unreadable.push({ id, saved: fs.existsSync(path.join(dir, DATABASE)) });
      continue;
    }
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      fs.rmSync(path.join(dir, DATABASE + suffix), { force: true });
      if (fs.existsSync(file + suffix)) fs.renameSync(file + suffix, path.join(dir, DATABASE + suffix));
    }
    kept.push(id);
  }
  fs.rmSync(from, { recursive: true, force: true });
  return { kept, unreadable };
}

function main(command, staged, listFile) {
  if (command === 'aside') return void aside();
  if (command === 'back') {
    const { kept, unreadable } = back();
    if (kept.length) console.error('[entrypoint] OpenClaw conversations in this pod are newer than the saved ones and stay.');
    // For the person in the session: the entrypoint hands it to the driver.
    if (unreadable.length) process.stdout.write('The conversations in this pod cannot be read after it ended unexpectedly. ' +
      (unreadable.every(item => item.saved) ? 'The session goes on from the last save. What came after it is missing.' : 'There is no saved one, so the session starts without them.') +
      ` The damaged file is kept as ${UNREADABLE} beside the new one, until the session is paused.`);
    return;
  }
  if (command !== 'stage' || !staged || !listFile) throw new Error('Usage: state.js <stage <folder> <list file>|aside|back>');
  const { names, unknown } = stage(staged);
  fs.writeFileSync(listFile, names.map(name => name + '\0').join(''), { mode: 0o600 });
  // Names only, and only on the output the server logs once per name.
  for (const name of unknown) console.log(plain(name, 120));
}

if (require.main === module) {
  try { main(...process.argv.slice(2)); } catch (error) { console.error('[openclaw] ' + error.message); process.exit(1); }
}

module.exports = { aside, back, copyDatabase, needRoom, stage };
