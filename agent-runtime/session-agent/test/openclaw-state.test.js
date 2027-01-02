'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const zlib = require('node:zlib');
const { stagedArchiveScript, signatureScript } = require('../../common/state-archive');
const driver = require('../../openclaw/driver');
const { aside, back, needRoom } = require('../../openclaw/state');

const STATE = path.join(__dirname, '../../openclaw/state.js');
const TOKEN = 'refresh-SECRET-0123456789';
const DB = '.openclaw/agents/main/agent/openclaw-agent.sqlite';

function place(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-state-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const put = (name, text = 'x') => { const file = path.join(home, '.openclaw', name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const open = (id = 'main') => {
    const file = path.join(home, '.openclaw/agents', id, 'agent/openclaw-agent.sqlite');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE IF NOT EXISTS transcript_events (seq INTEGER PRIMARY KEY, event_json TEXT); CREATE TABLE IF NOT EXISTS auth_profile_store (store_key TEXT, store_json TEXT)');
    return db;
  };
  const say = (db, text) => db.prepare('INSERT INTO transcript_events (event_json) VALUES (?)').run(text);
  const env = { PATH: process.env.PATH, HOME: home, OPENCLAW_STATE_DIR: path.join(home, '.openclaw') };
  /** As the server does it. */
  const save = () => {
    const work = fs.mkdtempSync(path.join(home, 'work-')), file = path.join(work, 'state.tgz'), names = path.join(work, 'names'), staged = path.join(work, 'staged');
    const run = spawnSync(process.execPath, [STATE, 'stage', staged, names], { cwd: home, env, encoding: 'utf8' });
    if (run.status) return { ...run, file };
    execFileSync('/bin/sh', ['-c', stagedArchiveScript(driver), 'sh', file, home, names, staged], { cwd: home });
    const list = execFileSync('tar', ['tzf', file], { encoding: 'utf8' }).split('\n').filter(name => name && !name.endsWith('/')).sort();
    return { ...run, file, list, raw: zlib.gunzipSync(fs.readFileSync(file)) };
  };
  const restore = (file, to = fs.mkdtempSync(path.join(home, 'pod-'))) => { execFileSync('tar', ['xzf', file, '-C', to]); return to; };
  const events = file => { const db = new DatabaseSync(file); try { return db.prepare('SELECT event_json FROM transcript_events ORDER BY seq').all().map(row => row.event_json); } finally { db.close(); } };
  return { home, env, put, open, say, save, restore, events };
}

test('a conversation is saved whole while OpenClaw has it open, and no sign-in with it', t => {
  const { put, open, say, save, restore, events } = place(t);
  for (const name of ['openclaw.json', 'workspace/AGENTS.md', 'workspace-two/USER.md', 'workspace/state/mine.txt', 'skills/a/SKILL.md', 'npm/projects/p/index.js', 'agents/main/sessions/old.jsonl', 'workspace/a name\nwith a line']) put(name);
  for (const name of ['state/openclaw.sqlite', 'client/credentials.sqlite', 'credentials/x.json', 'auth-profiles.json', '.auth-profiles.json.1.tmp', 'openclaw.json.bak', 'exec-approvals.json', 'logs/a.log',
    'agents/main/agent/auth-profiles.json.migrated-2027', 'agents/main/agent/auth-state.json', 'agents/main/agent/openclaw-agent.sqlite.pre-startup-migration-1.bak', 'agents/main/agent/openclaw-agent.sqlite.trajectories/a.log', 'agents/main/session-sqlite-import-archive/x']) put(name, TOKEN);
  const db = open(), two = open('two');
  say(db, 'first'); say(two, 'other agent');
  db.exec('BEGIN'); say(db, 'half a turn');
  // A row, and one that was deleted: both have to be gone from the file, not only from the table.
  two.prepare('INSERT INTO auth_profile_store VALUES (?, ?), (?, ?)').run('a', TOKEN, 'b', TOKEN + TOKEN); two.exec("DELETE FROM auth_profile_store WHERE store_key = 'b'");
  const saved = save();
  db.exec('COMMIT');
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(saved.stdout, '');
  assert.deepEqual(saved.list, ['.openclaw/agents/main/agent/openclaw-agent.sqlite', '.openclaw/agents/main/sessions/old.jsonl', '.openclaw/agents/two/agent/openclaw-agent.sqlite', '.openclaw/npm/projects/p/index.js',
    '.openclaw/openclaw.json', '.openclaw/skills/a/SKILL.md', '.openclaw/workspace-two/USER.md', '.openclaw/workspace/AGENTS.md', '.openclaw/workspace/a name\\nwith a line', '.openclaw/workspace/state/mine.txt'].sort());
  assert.equal(saved.raw.includes(TOKEN.slice(0, 14)), false);
  const pod = restore(saved.file);
  assert.deepEqual(events(path.join(pod, DB)), ['first']);
  assert.deepEqual(events(path.join(pod, DB.replace('main', 'two'))), ['other agent']);
  assert.deepEqual(two.prepare('SELECT store_key FROM auth_profile_store').all().length, 1, 'the one in use is not touched');
  assert.deepEqual(events(path.join(restore(save().file), DB)), ['first', 'half a turn']);
  db.close(); two.close();
});

test('a place that nobody knows is named and not saved', t => {
  const { put, save } = place(t);
  put('openclaw.json');
  for (const name of ['conversations.sqlite', 'agents/main/history/a', 'agents/main/agent/new.sqlite']) put(name, TOKEN);
  const saved = save();
  assert.deepEqual(saved.stdout.trim().split('\n').sort(), ['agents/main/agent/new.sqlite', 'agents/main/history', 'conversations.sqlite']);
  assert.equal(saved.raw.includes(TOKEN), false);
});

test('a database that cannot be copied saves nothing', t => {
  const { put, save } = place(t);
  put('openclaw.json'); put('agents/main/agent/openclaw-agent.sqlite', 'not a database '.repeat(100));
  const saved = save();
  assert.equal(saved.status, 1);
  assert.match(saved.stderr, /^\[openclaw\] .+/);
  assert.equal(fs.existsSync(saved.file), false);
});

test('without room for the copy the reason can be understood, and nothing is begun', t => {
  const { home, open, say } = place(t), db = open(); say(db, 'x'.repeat(3e6)); db.close();
  const from = path.join(home, DB), room = free => () => ({ bavail: free / 4096, bsize: 4096 });
  assert.throws(() => needRoom(from, home, room(2 * 2 ** 20)), /^Error: not enough space in \/tmp for a copy of the conversations \(6 MB needed, 2 MB free\)$/);
  needRoom(from, home, room(100 * 2 ** 20));
});

test('an idle session looks unchanged, and a new turn does not', t => {
  const { home, put, open, say } = place(t), look = () => execFileSync('/bin/sh', ['-c', signatureScript(driver)], { cwd: home, encoding: 'utf8' });
  const db = open(); say(db, 'a');
  const before = look();
  for (const name of ['logs/a.log', 'state/openclaw.sqlite', 'client/credentials.sqlite', 'tmp/a']) put(name);
  fs.utimesSync(path.join(home, '.openclaw'), 1, 1); const settled = look();
  put('logs/a.log', 'more'); put('state/openclaw.sqlite', 'more');
  assert.equal(look(), settled);
  say(db, 'b');
  assert.notEqual(look(), settled);
  assert.notEqual(before, '');
  db.close();
});

test('after a container that ended without a word the conversation in the pod stays, not the older saved one', t => {
  const { home, env, open, say, save, restore, events } = place(t);
  const file = path.join(home, DB), crash = (...texts) => { // leaves a -wal behind, as a killed process does
    const db = open(); for (const text of texts) say(db, text);
    const parts = ['', '-wal'].map(suffix => [suffix, fs.readFileSync(file + suffix)]); db.close();
    for (const [suffix, data] of parts) fs.writeFileSync(file + suffix, data);
  };
  const db = open(); say(db, 'saved'); db.close();
  const { file: archive } = save();
  crash('later');
  assert.ok(fs.statSync(file + '-wal').size > 0);
  aside(env); restore(archive, home); back(env);
  assert.deepEqual(events(file), ['saved', 'later']);
  assert.equal(fs.existsSync(path.join(home, '.openclaw/.agenthub-aside')), false);
  // Cut off between the two steps, and started again.
  crash('latest'); aside(env); restore(archive, home); aside(env); restore(archive, home); back(env);
  assert.deepEqual(events(file), ['saved', 'later', 'latest']);
  // One that cannot be read gives way to the saved one, without its -wal.
  fs.writeFileSync(file, 'broken'.repeat(1000)); fs.writeFileSync(file + '-wal', 'x');
  aside(env); restore(archive, home);
  assert.deepEqual(back(env), { kept: [], unreadable: [{ id: 'main', saved: true }] });
  assert.deepEqual(events(file), ['saved']);
  assert.equal(fs.existsSync(file + '-wal'), false);
  assert.match(fs.readFileSync(file + '.unreadable', 'utf8'), /^broken/);
  const after = save();
  assert.ok(after.stdout === '' && !after.raw.includes('brokenbroken'), 'kept in the pod only');
  // The next one replaces it. And without a saved one the person is told so.
  fs.writeFileSync(file, 'second'.repeat(1000)); aside(env);
  const said = spawnSync(process.execPath, [STATE, 'back'], { env, encoding: 'utf8' }).stdout;
  assert.match(said, /cannot be read.*There is no saved one/);
  assert.match(fs.readFileSync(file + '.unreadable', 'utf8'), /^second/);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['openclaw-agent.sqlite.unreadable']);
  // A new pod has none.
  fs.rmSync(path.join(home, '.openclaw'), { recursive: true }); aside(env); restore(archive, home); assert.deepEqual(back(env), { kept: [], unreadable: [] });
  assert.deepEqual(events(file), ['saved']);
});
