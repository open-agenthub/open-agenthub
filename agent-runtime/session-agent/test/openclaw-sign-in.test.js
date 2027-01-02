'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { exportStore, importPending, leaveForStart, prepare, provider, readStore, removeCopies, resolvePaths, runDoctor, validStore, waiting } = require('../../openclaw/sign-in');
const { watchCredential } = require('../../openclaw/auth-watcher');
const { spawn, spawnSync } = require('node:child_process');

const store = (id, secret, expires = 1000) => ({ version: 1, profiles: { [id]: { type: 'oauth', provider: id.split(':')[0], refresh: secret, expires } } });
const both = (...stores) => ({ version: 1, profiles: Object.assign({}, ...stores.map(item => item.profiles)) });
const SCRIPT = path.join(__dirname, '../../openclaw/sign-in.js');

function place(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-sign-in-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, '.openclaw'), agentDir = path.join(stateDir, 'agents/main/agent'), shared = path.join(stateDir, 'state/openclaw.sqlite');
  fs.mkdirSync(agentDir, { recursive: true });
  const env = { HOME: root, OPENCLAW_STATE_DIR: stateDir, OPENCLAW_AGENT_DIR: agentDir, OPENCLAW_AUTH_FILE: path.join(stateDir, 'auth-profiles.json'), AGENTHUB_OPENCLAW_SIGN_IN_DIR: path.join(root, 'sign-in') };
  const save = (value, table = 'config_machine_state') => {
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    const db = new DatabaseSync(shared);
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (state_key TEXT PRIMARY KEY, value_json TEXT, updated_at_ms INTEGER)`);
    db.prepare(`INSERT OR REPLACE INTO ${table} VALUES ('authProfiles.store', ?, 1)`).run(JSON.stringify(value));
    db.close();
  };
  // Imports as OpenClaw does: it adds to what is there, and keeps the file under another name.
  const calls = [];
  const doctor = async (environment, refuse = []) => {
    calls.push({ shared: fs.existsSync(shared) || fs.existsSync(path.join(stateDir, 'client')), config: JSON.parse(fs.readFileSync(environment.OPENCLAW_CONFIG_PATH, 'utf8')) });
    const file = path.join(agentDir, 'auth-profiles.json'), { order, ...given } = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const id of refuse) delete given.profiles[id];
    save(given);
    fs.renameSync(file, file + '.migrated-2027');
    return { code: 0, late: false };
  };
  const text = name => fs.readFileSync(name, 'utf8');
  return { root, env, agentDir, shared, save, doctor, calls, text, auth: () => JSON.parse(text(env.OPENCLAW_AUTH_FILE)) };
}

test('a saved sign-in goes in through OpenClaw, and nothing of it stays beside the conversations', async t => {
  const { env, agentDir, doctor, calls, save, auth, text } = place(t);
  save(store('openai:old', 'refresh-old')); // of another account
  fs.mkdirSync(path.join(env.OPENCLAW_STATE_DIR, 'client')); // belongs to that database
  const body = Buffer.from(JSON.stringify({ ...store('openai:new', 'refresh-new'), order: { openai: ['openai:new'] } }));
  fs.writeFileSync(env.OPENCLAW_AUTH_FILE, body);
  leaveForStart(body, env);
  assert.ok(waiting(env));
  assert.equal(exportStore(env), false, 'the old account must not replace the new file');
  assert.equal(await importPending(env, { run: doctor }), 0);
  assert.equal(waiting(env), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].shared, false);
  assert.equal(calls[0].config.plugins.entries.codex.enabled, false);
  assert.deepEqual(Object.keys(readStore(env).profiles), ['openai:new']);
  assert.equal(provider(env), 'openai');
  assert.deepEqual(fs.readdirSync(agentDir), []);
  // Nothing is renewed, so the file stays as the hub sent it.
  assert.equal(exportStore(env), false);
  assert.equal(text(env.OPENCLAW_AUTH_FILE), body.toString());
  save(store('openai:new', 'refresh-renewed'));
  assert.equal(exportStore(env), true);
  assert.deepEqual([auth().profiles['openai:new'].refresh, auth().order], ['refresh-renewed', { openai: ['openai:new'] }]);
});

test('a failed import leaves no copy, keeps the sign-in for the next try, and does not touch the file of the hub', async t => {
  const { env, agentDir, text } = place(t), body = Buffer.from(JSON.stringify(store('openai:new', 'refresh-new')));
  fs.writeFileSync(env.OPENCLAW_AUTH_FILE, body);
  leaveForStart(body, env);
  const broken = [async () => ({ code: 1, late: false }), async () => ({ code: null, late: true }), async () => { fs.renameSync(path.join(agentDir, 'auth-profiles.json'), path.join(agentDir, 'auth-profiles.json.migrated-1')); throw new Error('stopped'); }];
  for (const run of broken) {
    await assert.rejects(importPending(env, { run }), error => !error.message.includes('refresh-new'));
    assert.deepEqual(fs.readdirSync(agentDir), []);
    assert.ok(waiting(env));
    assert.equal(exportStore(env), false);
  }
  assert.equal(text(env.OPENCLAW_AUTH_FILE), body.toString());
});

test('an account OpenClaw does not take blocks nothing and is never lost', async t => {
  const { env, doctor, save, auth, text } = place(t);
  const body = Buffer.from(JSON.stringify(both(store('openai:one', 'refresh-1'), store('anthropic:odd', 'refresh-odd'))));
  fs.writeFileSync(env.OPENCLAW_AUTH_FILE, body);
  leaveForStart(body, env);
  assert.equal(await importPending(env, { run: given => doctor(given, ['anthropic:odd']) }), 1);
  assert.equal(exportStore(env), false);
  assert.equal(text(env.OPENCLAW_AUTH_FILE), body.toString());
  save(store('openai:one', 'refresh-2'));
  assert.equal(exportStore(env), true);
  assert.deepEqual(Object.fromEntries(Object.entries(auth().profiles).map(([id, profile]) => [id, profile.refresh])), { 'openai:one': 'refresh-2', 'anthropic:odd': 'refresh-odd' });
  leaveForStart(body, env);
  await assert.rejects(importPending(env, { run: given => doctor(given, ['openai:one', 'anthropic:odd']) }));
});

test('a token that doctor renews during the import reaches the hub, also when the import then fails', async t => {
  const { env, save, doctor, auth } = place(t), body = Buffer.from(JSON.stringify(store('openai:one', 'refresh-old')));
  fs.writeFileSync(env.OPENCLAW_AUTH_FILE, body);
  leaveForStart(body, env);
  const renew = late => async () => { save(store('openai:one', 'refresh-renewed', 2000)); return { code: late ? null : 0, late }; };
  await assert.rejects(importPending(env, { run: renew(true) }), /too long/);
  await importPending(env, { run: doctor });
  assert.equal(exportStore(env), true);
  assert.equal(auth().profiles['openai:one'].refresh, 'refresh-renewed');
  fs.writeFileSync(env.OPENCLAW_AUTH_FILE, body);
  leaveForStart(body, env);
  await importPending(env, { run: renew(false) });
  assert.equal(exportStore(env), true);
  assert.equal(auth().profiles['openai:one'].refresh, 'refresh-renewed');
});

test('what is left of one account never comes back after a change to another, though both have the same id', async t => {
  const { root, env, doctor, save, auth, text } = place(t), secret = path.join(root, 'secret.json'), ID = 'openai:default';
  const a = JSON.stringify(store(ID, 'refresh-A', 1000)), b = JSON.stringify(store(ID, 'refresh-B', 1500));
  const running = async () => { fs.writeFileSync(secret, a); prepare(undefined, env); prepare(secret, env); await importPending(env, { run: doctor }); save(store(ID, 'refresh-A2', 9000)); };
  const starts = async () => { prepare(secret, env); await importPending(env, { run: doctor }); exportStore(env); return [readStore(env).profiles[ID].refresh, auth().profiles[ID].refresh]; };
  await running(); // control: the same secret
  assert.deepEqual(await starts(), ['refresh-A2', 'refresh-A2']);
  await running(); // the hub has B, and nobody told this pod
  fs.writeFileSync(secret, b);
  assert.deepEqual(await starts(), ['refresh-B', 'refresh-B']);
  await running(); // told, but the container ended before the import
  leaveForStart(Buffer.from(b), env);
  fs.writeFileSync(secret, b);
  assert.deepEqual(await starts(), ['refresh-B', 'refresh-B']);
  await running(); // and the mounted secret still is the old one
  leaveForStart(Buffer.from(b), env);
  assert.deepEqual(await starts(), ['refresh-B', 'refresh-B']);
  await running(); // ended in the middle of the import of A, which doctor had renewed
  leaveForStart(Buffer.from(a), env);
  await assert.rejects(importPending(env, { run: async () => { save(store(ID, 'refresh-A3', 9500)); return { code: null, late: true }; } }));
  fs.writeFileSync(secret, b);
  assert.deepEqual(await starts(), ['refresh-B', 'refresh-B']);
  await running(); // sent to the hub, which mounts exactly that, written in another order
  exportStore(env);
  const sent = JSON.parse(text(env.OPENCLAW_AUTH_FILE));
  fs.writeFileSync(secret, JSON.stringify({ profiles: { [ID]: Object.fromEntries(Object.entries(sent.profiles[ID]).reverse()) }, version: 1 }));
  save(store(ID, 'refresh-A4', 9900));
  assert.deepEqual(await starts(), ['refresh-A4', 'refresh-A4']);
  // The same file by chance, but the accounts name themselves.
  const named = (refresh, expires, accountId) => ({ version: 1, profiles: { [ID]: { ...store(ID, refresh, expires).profiles[ID], accountId } } });
  await running();
  fs.writeFileSync(secret, JSON.stringify(named('refresh-A', 1000, 'x')));
  prepare(undefined, env); prepare(secret, env); await importPending(env, { run: doctor });
  save(named('refresh-Y', 9999, 'y'));
  assert.equal((await starts())[0], 'refresh-A');
});

test('a container that ended without a word does not lose a token renewed just before', async t => {
  const { root, env, doctor, save, auth, text } = place(t), secret = path.join(root, 'secret.json');
  const body = JSON.stringify(both(store('openai:one', 'refresh-old', 1000), store('openai:two', 'refresh-two', 5000)));
  fs.writeFileSync(secret, body);
  prepare(secret, env);
  await importPending(env, { run: doctor });
  save(both(store('openai:one', 'refresh-renewed', 2000), store('openai:two', 'refresh-stale', 3000), store('openai:gone', 'refresh-gone', 9000)));
  prepare(secret, env);
  assert.equal(readStore(env), null);
  assert.equal(text(env.OPENCLAW_AUTH_FILE), body, 'the watcher starts from what the hub has');
  prepare(secret, env); // cut off before the import, and started again
  await importPending(env, { run: doctor });
  assert.equal(exportStore(env), true);
  assert.deepEqual(Object.fromEntries(Object.entries(auth().profiles).map(([id, profile]) => [id, profile.refresh])), { 'openai:one': 'refresh-renewed', 'openai:two': 'refresh-two' });
  // Without a sign-in of the hub nothing is left.
  prepare(undefined, env);
  assert.ok(!waiting(env) && readStore(env) === null);
});

test('no message quotes a sign-in', async t => {
  const { root, env, save, shared } = place(t), MARK = 'MARKER-refresh', seen = [];
  const broken = `{"profiles":{"a":${MARK}`;
  const script = (...args) => { const run = spawnSync(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }); assert.notEqual(run.status, 0, args[0]); seen.push(run.stdout + run.stderr); };
  assert.throws(() => JSON.parse(broken), new RegExp(MARK.slice(0, 5)), 'JSON.parse does quote it');
  save({});
  const db = new DatabaseSync(shared); db.prepare('UPDATE config_machine_state SET value_json = ?').run(broken); db.close();
  for (const command of ['export', 'provider']) script(command);
  const warn = text => seen.push(text);
  const watcher = watchCredential({ source: env.OPENCLAW_AUTH_FILE, callbackUrl: 'http://127.0.0.1:9', callbackToken: 't', exportImpl: () => exportStore(env), logger: { warn, info: warn } });
  await watcher.ready; await watcher.poll(); watcher.stop();
  assert.equal(seen.filter(text => text.includes('cannot be read')).length, 1);
  fs.writeFileSync(path.join(root, 'secret'), broken); script('prepare', path.join(root, 'secret'));
  fs.mkdirSync(path.dirname(resolvePaths(env).pending), { recursive: true }); fs.writeFileSync(resolvePaths(env).pending, broken); script('import');
  assert.throws(() => leaveForStart(Buffer.from(broken), env), error => { seen.push(error.message); return true; });
  assert.ok(seen.length >= 6);
  for (const text of seen) assert.ok(!/MARK|refresh/.test(text), text);
});

test('a doctor that takes too long ends with everything it has started', async t => {
  const { root, env } = place(t), bin = path.join(root, 'bin'), mark = path.join(root, 'still-there');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'openclaw'), `#!/bin/sh\n(sleep 1.5; touch '${mark}') &\nsleep 30\n`, { mode: 0o755 });
  assert.deepEqual(await runDoctor({ ...env, PATH: bin + ':/usr/bin:/bin' }, 300), { code: null, late: true });
  await new Promise(resolve => setTimeout(resolve, 2000));
  assert.equal(fs.existsSync(mark), false);
});

test('on SIGTERM the watcher sends a token renewed since its last look', async t => {
  const { env, save } = place(t), got = [];
  const server = require('node:http').createServer((request, response) => { let body = ''; request.on('data', part => { body += part; }); request.on('end', () => { got.push(body); response.end(); }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const child = spawn(process.execPath, [path.join(__dirname, '../../openclaw/auth-watcher.js')], { stdio: 'ignore', env: { PATH: process.env.PATH, ...env, AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${server.address().port}`, AGENTHUB_CALLBACK_TOKEN: 't', AGENTHUB_OPENCLAW_AUTH_EXPECT_CREATE: '1' } });
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(got.length, 0);
  save(store('openai:one', 'refresh-last-second'));
  child.kill('SIGTERM');
  await new Promise(resolve => child.on('exit', resolve));
  assert.equal(JSON.parse(got[0]).profiles['openai:one'].refresh, 'refresh-last-second');
});

test('a renewed sign-in reaches the file once, and no sign-in or an unknown database never does', t => {
  const { env, save, shared, auth, text } = place(t);
  assert.equal(exportStore(env), false);
  save(store('openai:one', 'refresh-1'));
  assert.equal(exportStore(env), true);
  assert.equal(exportStore(env), false);
  save(store('openai:one', 'refresh-2'));
  assert.equal(exportStore(env), true);
  assert.equal(auth().profiles['openai:one'].refresh, 'refresh-2');
  const before = text(env.OPENCLAW_AUTH_FILE);
  save({ version: 1, profiles: {} });
  assert.equal(exportStore(env), false);
  fs.rmSync(shared);
  save(store('openai:one', 'refresh-3'), 'somewhere_else');
  assert.throws(() => exportStore(env), /another place/);
  assert.equal(text(env.OPENCLAW_AUTH_FILE), before);
});

test('copies are removed for every agent, and nothing else is', t => {
  const { env, agentDir } = place(t), other = path.join(env.OPENCLAW_STATE_DIR, 'agents/two/agent');
  fs.mkdirSync(other, { recursive: true });
  for (const dir of [agentDir, other]) for (const name of ['auth-profiles.json', 'auth-profiles.json.migrated-1', 'auth-state.json', 'auth.json.bak', 'openclaw-agent.sqlite', 'author.json']) fs.writeFileSync(path.join(dir, name), 'x');
  removeCopies(env);
  for (const dir of [agentDir, other]) assert.deepEqual(fs.readdirSync(dir).sort(), ['author.json', 'openclaw-agent.sqlite']);
});

test('only an object with at least one account counts as a sign-in', () => {
  for (const value of [null, [], {}, { profiles: null }, { profiles: [] }, { profiles: {} }]) assert.equal(validStore(value), false);
  assert.equal(validStore(store('a:b', 'c')), true);
});
