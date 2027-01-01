'use strict';

// A session on a token from `claude setup-token` (docs/claude-setup-token.md).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const driver = require('../../claude/driver');
const setup = require('../../claude/setup-token');
const { watchCredential } = require('../../claude/auth-watcher');
const { createSecretMask } = require('../../common/secret-mask');
const { createHarness, requestHttp } = require('./common-server-harness');

const TOKEN = 'sk-ant-oat01-' + 'a'.repeat(80) + '-AA';
const OTHER = 'sk-ant-oat01-' + 'b'.repeat(80) + '-AA';
const file = token => Buffer.from(JSON.stringify({ claudeSetupToken: { token, expiresAt: '2027-10-18' } }));
const LOGIN = Buffer.from('{"claudeAiOauth":{"accessToken":"a","refreshToken":"r"}}');

function pod(t, content, more = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-setup-token-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const mount = path.join(home, 'mounted.json'), login = path.join(home, '.claude', '.credentials.json');
  fs.mkdirSync(path.dirname(login));
  fs.writeFileSync(mount, content);
  const env = { HOME: home, AGENTHUB_MODE: 'interactive', AGENTHUB_AUTH_MODE: 'subscription', AGENTHUB_CLAUDE_MOUNT: mount, ...more };
  const agentEnv = { ...env, ...driver.prepare(env)?.childEnv };
  return { home, env, login, agentEnv, start: () => driver.startEnv(agentEnv) };
}

test('only the CLI gets the token, and no key beside it', t => {
  const p = pod(t, file(TOKEN), { AGENTHUB_AUTH_MODE: 'auto', ANTHROPIC_API_KEY: 'key', ANTHROPIC_AUTH_TOKEN: 'bearer' });

  assert.equal(p.start().CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
  assert.equal('ANTHROPIC_API_KEY' in p.start(), false);
  assert.equal('ANTHROPIC_AUTH_TOKEN' in p.start(), false);
  assert.equal(JSON.stringify([p.env, p.agentEnv, driver.buildCommand(p.env, true)]).includes(TOKEN), false);
  assert.equal(fs.existsSync(p.login), false);
});

test('the settings of a start leave the key out while the session is on a token', t => {
  const p = pod(t, file(TOKEN), { AGENTHUB_AUTH_MODE: 'auto', ANTHROPIC_API_KEY: 'key', ANTHROPIC_AUTH_TOKEN: 'bearer' });
  const given = () => {
    const { args } = driver.buildCommand(p.env, true), text = fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8');
    assert.equal(text.includes(TOKEN), false);
    const { ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN } = JSON.parse(text).env;
    return [ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN];
  };
  assert.deepEqual(given(), ['', '']);
  // Signed in inside the session: still the person's plan, as in the environment of the start.
  fs.writeFileSync(p.login, LOGIN);
  assert.deepEqual(given(), ['', '']);
  // Switched to a sign-in account: as in a session that began there.
  driver.installCredential(p.env, LOGIN, p.login);
  assert.deepEqual(given(), ['key', 'bearer']);
});

test('a sign-in, an API key and an own endpoint start as before', t => {
  const login = pod(t, LOGIN, { AGENTHUB_AUTH_MODE: 'auto', ANTHROPIC_API_KEY: 'key' });
  assert.equal(login.start().ANTHROPIC_API_KEY, 'key');
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in login.start(), false);
  const endpoint = pod(t, file(TOKEN), { AGENTHUB_AUTH_MODE: 'customendpoint', AGENTHUB_MODEL_ENDPOINT_URL: 'https://llm.example.com', AGENTHUB_MODEL_NAME: 'm' });
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in endpoint.start(), false);
  assert.ok(endpoint.start().ANTHROPIC_AUTH_TOKEN);
});

test('another account for the running session, in both directions', t => {
  const p = pod(t, LOGIN);
  assert.equal(driver.validCredential(file(TOKEN)), true);
  driver.installCredential(p.env, file(TOKEN), p.login);
  assert.equal(p.start().CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
  assert.equal(driver.takesLiveReload(p.env, LOGIN), false);
  driver.installCredential(p.env, file(OTHER), p.login);
  assert.equal(p.start().CLAUDE_CODE_OAUTH_TOKEN, OTHER);
  driver.installCredential(p.env, LOGIN, p.login);
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in p.start(), false);
  assert.deepEqual(fs.readFileSync(p.login), LOGIN);
  assert.equal(driver.takesLiveReload(p.env, LOGIN), true);
  assert.equal(driver.takesLiveReload(p.env, file(TOKEN)), false);

  // Both tokens were in the output of this session.
  const mask = createSecretMask({ env: {}, own: driver.secretValues });
  mask.refresh();
  assert.equal(mask.mask(`x ${TOKEN} y ${OTHER}`), 'x [secret:CLAUDE_CODE_OAUTH_TOKEN] y [secret:CLAUDE_CODE_OAUTH_TOKEN]');
});

test('after a sign-in inside the session the next start uses that login', t => {
  const p = pod(t, file(TOKEN));
  fs.writeFileSync(p.login, LOGIN);
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in p.start(), false);
  assert.equal(driver.takesLiveReload(p.env, LOGIN), true);
});

test('only a file with exactly one setup token is one', () => {
  for (const wrong of ['', '[]', '{}', '{"claudeSetupToken":{"token":"short"}}',
    JSON.stringify({ claudeSetupToken: { token: TOKEN }, claudeAiOauth: { accessToken: 'a', refreshToken: 'r' } }),
    JSON.stringify({ claudeSetupToken: { token: TOKEN + '\n' } })]) assert.equal(setup.parse(Buffer.from(wrong)), null, wrong);
});

test('a login made in a token session is uploaded only with the name of its account', async t => {
  const p = pod(t, file(TOKEN)), sent = [], identity = path.join(p.home, '.claude.json');
  const watcher = watchCredential({ source: p.login, identitySource: identity, callbackUrl: 'http://hub', callbackToken: 't', expectCreate: true,
    identityRequired: () => fs.existsSync(setup.markFile(p.env)), setIntervalImpl: () => 0, clearIntervalImpl() {},
    logger: { info() {}, warn() {} }, fetchImpl: async (url, options) => { sent.push(options.headers); return { ok: true }; } });
  await watcher.ready;
  fs.writeFileSync(p.login, LOGIN);
  await watcher.poll();
  assert.equal(sent.length, 0);
  fs.writeFileSync(identity, JSON.stringify({ oauthAccount: { accountUuid: 'person', organizationUuid: 'org', emailAddress: 'me@example.com' } }));
  await watcher.poll();
  assert.equal(sent.length, 1);
  assert.ok(sent[0]['X-Agent-Identity']);
});

test('a refusal comes from the CLI\'s own record, once per start, and never from words', async t => {
  const p = pod(t, file(TOKEN)), sent = [], transcript = path.join(p.home, 't.jsonl');
  let time = Date.now() - 1000;
  const watch = setup.createWatch({ env: p.env, files: fs.promises, interactive: true, extensionAlive: () => true, now: () => time,
    send: async (route, body) => { sent.push([route, body]); return true; } });
  watch.started();
  const row = more => JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), ...more }) + '\n';
  const refusal = { isApiErrorMessage: true, error: 'authentication_failed', apiErrorStatus: 401 };
  fs.writeFileSync(transcript, row({ message: { content: 'isApiErrorMessage true "authentication_failed"' } }) +
    row({ isApiErrorMessage: true, error: 'rate_limit' }) + row({ ...refusal, timestamp: '2020-01-01T00:00:00Z' }));
  await watch.check(transcript);
  assert.deepEqual(sent, []);
  fs.appendFileSync(transcript, row(refusal));
  await watch.check(transcript);
  fs.appendFileSync(transcript, row(refusal));
  await watch.check(transcript);
  assert.deepEqual(sent, [['/setup-token-refused', { fingerprint: setup.fingerprint(TOKEN) }], ['/runtime-notices', { notices: ['setup-token-refused'] }]]);
  // Another token: nothing left to say.
  time = Date.now() + 5000;
  watch.started();
  await watch.check(transcript);
  assert.deepEqual(sent.slice(2), [['/runtime-notices', { notices: [] }]]);
});

test('a missing extension is told after a minute and taken back when it answers', async t => {
  const p = pod(t, file(TOKEN)), sent = [];
  let time = 1000, alive = false;
  const options = { env: p.env, files: fs.promises, interactive: true, extensionAlive: () => alive, now: () => time, send: async (route, body) => { sent.push(body.notices); } };
  const watch = setup.createWatch(options);
  watch.started();
  await watch.check(null);
  assert.equal(watch.extensionMissing(), false);
  time += 61_000;
  await watch.check(null);
  assert.equal(watch.extensionMissing(), true);
  alive = true;
  await watch.check(null);
  await new Promise(setImmediate);
  assert.deepEqual(sent, [['extension-missing'], []]);

  // A sign-in and an unattended run have no such notice.
  const unattended = setup.createWatch({ ...options, interactive: false, extensionAlive: () => false });
  unattended.started();
  time += 61_000;
  assert.equal(unattended.extensionMissing(), false);
});

test('without the extension a normal message becomes the next turn instead of waiting in the inbox', async () => {
  for (const missing of [false, true]) {
    const h = createHarness({ AGENTHUB_CALLBACK_URL: 'http://hub/internal/sessions/s1', AGENTHUB_CALLBACK_TOKEN: 'correct-token',
      AGENTHUB_MOD_TOKEN: 'mod', AGENTHUB_MOD_NEXT_TURN: '1' }, { turnHooks: true, fleetNextTurn: false,
      createAccountWatch: () => ({ started() {}, check: async () => {}, extensionMissing: () => missing }) });
    const answer = await requestHttp(h, 'POST', '/agenthub/messages', { 'X-Agent-Token': 'correct-token', 'Content-Type': 'application/json' },
      JSON.stringify({ id: 'm1', from: 'a', body: 'hello', priority: false }));
    assert.equal(JSON.parse(answer.body).delivered, missing ? 'next-turn' : 'unavailable');
    await requestHttp(h, 'POST', '/agenthub/turn', { 'X-Agent-Token': 'correct-token', 'Content-Type': 'application/json' }, '{"event":"stop"}', '127.0.0.1');
    assert.equal(h.requests.some(r => r.url.endsWith('/messages?via=next_turn')), missing);
  }
});

test('the entrypoint finds the token, leaves no login file and asks for no sign-in', t => {
  const p = pod(t, file(TOKEN));
  fs.writeFileSync(p.login, LOGIN);
  const runtime = path.join(__dirname, '..', '..');
  const text = fs.readFileSync(path.join(runtime, 'claude', 'entrypoint.sh'), 'utf8');
  const section = text.slice(text.indexOf('AUTH_EXPECT_CREATE=1'), text.indexOf('CLAUDE_WORKDIR=')).replaceAll('/secrets/claude/credentials.json', p.env.AGENTHUB_CLAUDE_MOUNT);
  const run = spawnSync('bash', ['-c', 'set -euo pipefail\n' + section + '\necho "${AGENTHUB_CLAUDE_SIGN_IN:-0} $AUTH_EXPECT_CREATE"'],
    { env: { PATH: process.env.PATH, HOME: p.home, RUNTIME: runtime }, encoding: 'utf8' });
  assert.equal(run.stdout, '[entrypoint] Claude setup token in use.\n0 1\n', run.stderr);
  assert.equal(fs.existsSync(p.login), false);
});
