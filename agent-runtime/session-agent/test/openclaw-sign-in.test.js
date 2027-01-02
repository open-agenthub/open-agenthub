'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { exportStore, importPending, leaveForStart, provider, readStore, removeCopies, validStore, waiting } = require('../../openclaw/sign-in');
const { baselineFile, readBaselineHash, sha256 } = require('../../common/credential-install');

const store = (id, secret) => ({ version: 1, profiles: { [id]: { type: 'oauth', provider: id.split(':')[0], refresh: secret } } });

function place(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-sign-in-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, '.openclaw'), agentDir = path.join(stateDir, 'agents/main/agent'), shared = path.join(stateDir, 'state/openclaw.sqlite');
  fs.mkdirSync(agentDir, { recursive: true });
  const env = { HOME: root, OPENCLAW_STATE_DIR: stateDir, OPENCLAW_AGENT_DIR: agentDir, OPENCLAW_AUTH_FILE: path.join(stateDir, 'auth-profiles.json'), AGENTHUB_OPENCLAW_PENDING_SIGN_IN: path.join(root, 'pending.json') };
  const save = (value, table = 'config_machine_state') => {
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    const db = new DatabaseSync(shared);
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (state_key TEXT PRIMARY KEY, value_json TEXT, updated_at_ms INTEGER)`);
    db.prepare(`INSERT OR REPLACE INTO ${table} VALUES ('authProfiles.store', ?, 1)`).run(JSON.stringify(value));
    db.close();
  };
  // Imports as OpenClaw does: it adds to what is there, and keeps the file under another name.
  const calls = [];
  const doctor = (command, args, options) => {
    calls.push({ command, args, shared: fs.existsSync(shared) || fs.existsSync(path.join(stateDir, 'client')), config: JSON.parse(fs.readFileSync(options.env.OPENCLAW_CONFIG_PATH, 'utf8')) });
    const file = path.join(agentDir, 'auth-profiles.json');
    save(JSON.parse(fs.readFileSync(file, 'utf8')));
    fs.renameSync(file, file + '.migrated-2027');
    return { status: 0 };
  };
  const text = name => fs.readFileSync(name, 'utf8');
  return { root, env, agentDir, shared, save, doctor, calls, text, auth: () => JSON.parse(text(env.OPENCLAW_AUTH_FILE)) };
}

test('a saved sign-in goes in through OpenClaw, and nothing of it stays beside the conversations', t => {
  const { env, agentDir, doctor, calls, save, auth, text } = place(t);
  save(store('openai:old', 'refresh-old')); // of another account
  fs.mkdirSync(path.join(env.OPENCLAW_STATE_DIR, 'client')); // belongs to that database
  const body = Buffer.from(JSON.stringify({ ...store('openai:new', 'refresh-new'), order: { openai: ['openai:new'] } }));
  fs.writeFileSync(env.OPENCLAW_AUTH_FILE, body);
  leaveForStart(body, env);
  assert.ok(waiting(env));
  assert.equal(exportStore(env), false, 'the old account must not replace the new file');
  importPending(env, { run: doctor });
  assert.equal(waiting(env), false);
  assert.deepEqual(calls.map(call => [call.command, ...call.args, call.shared]), [['openclaw', 'doctor', '--fix', '--non-interactive', false]]);
  assert.equal(calls[0].config.plugins.entries.codex.enabled, false);
  assert.deepEqual(Object.keys(readStore(env).profiles), ['openai:new']);
  assert.equal(provider(env), 'openai');
  assert.deepEqual(fs.readdirSync(agentDir), []);
  assert.deepEqual(auth().order, { openai: ['openai:new'] });
  assert.equal(readBaselineHash(baselineFile(env)), sha256(Buffer.from(text(env.OPENCLAW_AUTH_FILE))));
});

test('a failed import leaves no copy, keeps the sign-in for the next try, and does not touch the file of the hub', t => {
  const { env, agentDir, text } = place(t), body = Buffer.from(JSON.stringify(store('openai:new', 'refresh-new')));
  fs.writeFileSync(env.OPENCLAW_AUTH_FILE, body);
  leaveForStart(body, env);
  const broken = [() => ({ status: 1 }), () => ({ status: null, error: { code: 'ETIMEDOUT' } }), () => { fs.renameSync(path.join(agentDir, 'auth-profiles.json'), path.join(agentDir, 'auth-profiles.json.migrated-1')); throw new Error('stopped'); }];
  for (const run of broken) {
    assert.throws(() => importPending(env, { run }), error => !error.message.includes('refresh-new'));
    assert.deepEqual(fs.readdirSync(agentDir), []);
    assert.ok(waiting(env));
  }
  assert.equal(text(env.OPENCLAW_AUTH_FILE), body.toString());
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
