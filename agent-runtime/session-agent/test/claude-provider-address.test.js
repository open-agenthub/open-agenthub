'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const driver = require('../../claude/driver');

function command(env) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-address-'));
  const all = { HOME: home, AGENTHUB_MODE: 'interactive', AGENTHUB_CLAUDE_SESSION_ID: 'claude-session', ...env };
  const prepared = driver.prepare(all);
  const { args } = driver.buildCommand(all, true);
  const at = args.indexOf('--settings');
  const file = at < 0 ? null : args[at + 1];
  return { args, file, settings: file && JSON.parse(fs.readFileSync(file, 'utf8')), mode: file && fs.statSync(file).mode & 0o777, prepared, env: all };
}

test('a Claude session with a sign-in names its provider itself', () => {
  for (const AGENTHUB_AUTH_MODE of ['subscription', 'auto', 'apikey']) {
    const { settings, mode } = command({ AGENTHUB_AUTH_MODE });
    assert.equal(settings.env.ANTHROPIC_API_KEY, '');
    assert.equal(settings.env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com');
    assert.equal(settings.env.HTTPS_PROXY, '');
    assert.equal(settings.apiKeyHelper, '');
    assert.equal(mode, 0o600);
  }
});

test('the proxy and certificates of the instance stay, outside the logged command line', () => {
  const { settings, args } = command({ AGENTHUB_AUTH_MODE: 'subscription', HTTPS_PROXY: 'http://user:word@proxy.example.com:3128',
    NO_PROXY: '.example.com', NODE_EXTRA_CA_CERTS: '/etc/agenthub/ca.crt' });
  assert.equal(settings.env.HTTPS_PROXY, 'http://user:word@proxy.example.com:3128');
  assert.equal(settings.env.NO_PROXY, '.example.com');
  assert.equal(settings.env.NODE_EXTRA_CA_CERTS, '/etc/agenthub/ca.crt');
  assert.equal(args.join(' ').includes('word'), false);
});

test('the key of the person stays, in the file and nowhere else', () => {
  for (const AGENTHUB_AUTH_MODE of ['apikey', 'auto']) {
    const { settings, args, env, prepared } = command({ AGENTHUB_AUTH_MODE, ANTHROPIC_API_KEY: 'own-key' });
    assert.equal(settings.env.ANTHROPIC_API_KEY, 'own-key');
    assert.equal(prepared.childEnv.ANTHROPIC_API_KEY, 'own-key');
    assert.equal(JSON.stringify([args, env]).includes('own-key'), false);
  }
  // The next session of this process has none.
  assert.equal(command({ AGENTHUB_AUTH_MODE: 'subscription' }).settings.env.ANTHROPIC_API_KEY, '');
});

test('a session with an endpoint of its own stays at that endpoint, with its key and model', () => {
  const given = { AGENTHUB_AUTH_MODE: 'customendpoint', AGENTHUB_MODEL_ENDPOINT_URL: 'https://llm.example.com', AGENTHUB_MODEL_NAME: 'first', AGENTHUB_MODEL_API_KEY: 'server-key' };
  const { settings, args, prepared, env } = command(given);
  for (const name of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) {
    assert.ok(settings.env[name], name);
    assert.equal(settings.env[name], prepared.childEnv[name]);
  }
  assert.equal(settings.env.ANTHROPIC_API_KEY, '');
  assert.equal(JSON.stringify([args, env]).includes('server-key'), false);
  // Another model for the running session holds at its next start.
  driver.modelSwitch.childEnv('second');
  const next = driver.buildCommand(env, true).args;
  assert.equal(JSON.parse(fs.readFileSync(next[next.indexOf('--settings') + 1], 'utf8')).env.ANTHROPIC_MODEL, 'second');
  // Nothing of it in the next session, and a sign-in leaves the model to the settings as before.
  const login = command({ AGENTHUB_AUTH_MODE: 'subscription', AGENTHUB_MODEL_NAME: 'x' }).settings.env;
  assert.equal(login.ANTHROPIC_AUTH_TOKEN, '');
  assert.equal('ANTHROPIC_MODEL' in login, false);
});

test('the agent\'s commands do not get the variables that only this file brings', () => {
  const { settings } = command({ AGENTHUB_AUTH_MODE: 'subscription', HTTPS_PROXY: 'http://proxy.example.com:3128' });
  const envFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-env-')), 'env');
  const run = (script, env) => require('node:child_process').execFileSync('bash', ['-c', script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  const hook = settings.hooks.SessionStart[0].hooks[0].command;
  assert.equal(run(hook, {}), '');
  run(hook, { CLAUDE_ENV_FILE: envFile });
  const seen = run(`. '${envFile}'; env`, settings.env);
  assert.match(seen, /^HTTPS_PROXY=http:\/\/proxy/m);
  assert.doesNotMatch(seen, /^(ANTHROPIC|CLAUDE)_|^http_proxy|^NODE_/m);
  // What somebody sets for a command on purpose stays.
  assert.match(run(`. '${envFile}'; env`, { ...settings.env, ANTHROPIC_BASE_URL: 'https://llm.example.com' }), /^ANTHROPIC_BASE_URL=https:\/\/llm\.example\.com$/m);
});

test('every start writes a new file and removes the one before', () => {
  const env = { AGENTHUB_AUTH_MODE: 'subscription' };
  const first = command(env), second = command(env);
  assert.notEqual(path.dirname(first.file), path.dirname(second.file));
  assert.equal(fs.existsSync(path.dirname(first.file)), false);
  assert.equal(fs.statSync(path.dirname(second.file)).mode & 0o777, 0o700);
});
