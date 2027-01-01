'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const runtime = path.join(__dirname, '..', '..');
const { environment, useLauncher, writeEnvironment } = require('../../claude/own-hooks');

function folder() { return fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-own-hooks-')); }

test('every hook of the session starts without a shell and with an empty environment', () => {
  const rendered = JSON.parse(execFileSync('bash', [path.join(runtime, 'claude/hooks/mcp-policy-hook.sh'), '--settings'], { encoding: 'utf8' }));
  const before = Object.values(rendered.hooks).flat(), after = Object.entries(useLauncher(rendered, { RUNTIME: '/r' }, '/node').hooks);
  const all = after.flatMap(([event, groups]) => groups.flatMap(group => group.hooks.map(hook => [event, hook])));
  assert.equal(all.length, before.flatMap(group => group.hooks).length);
  assert.ok(all.length > 8);
  for (const [event, hook] of all) {
    assert.equal(hook.command, '/usr/bin/env');
    assert.deepEqual(hook.args.slice(0, 4), ['-i', '/node', '/r/claude/own-hook.mjs', event]);
    assert.equal(hook.args.length, 5);
    assert.ok(hook.timeout || event === 'Notification');
  }
  // Matchers and order stay.
  assert.deepEqual(after.flatMap(([, groups]) => groups.map(group => group.matcher)), before.map(group => group.matcher));
});

test('a hook gets the session and the connection of the pod, and no model key', () => {
  assert.deepEqual(environment({ PATH: '/bin', HOME: '/h', AGENTHUB_CALLBACK_URL: 'https://hub.example.com', AGENTHUB_MODEL_LAUNCH: 'l', CURL_CA_BUNDLE: '/ca',
    HTTPS_PROXY: 'http://proxy.example.com', BASH_ENV: '/x', CURL_HOME: '/y', ANTHROPIC_API_KEY: 'a', AGENTHUB_MODEL_API_KEY: 'b', MY_SECRET: 'c' }),
  { PATH: '/bin', HOME: '/h', AGENTHUB_CALLBACK_URL: 'https://hub.example.com', AGENTHUB_MODEL_LAUNCH: 'l', CURL_CA_BUNDLE: '/ca', HTTPS_PROXY: 'http://proxy.example.com' });
});

/** A copy whose value file is in `dir`. */
function copy(dir) {
  for (const name of ['claude/own-hooks.js', 'claude/own-hook.mjs', 'common/builtin-servers.js']) {
    fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), fs.readFileSync(path.join(runtime, name), 'utf8').replace('/tmp/agenthub-hook-env.json', path.join(dir, 'values.json')));
  }
  return path.join(dir, 'values.json');
}

test('the command runs with the saved values, its input and its exit code', () => {
  const dir = folder(), file = copy(dir);
  writeEnvironment({ PATH: process.env.PATH, AGENTHUB_MODE: 'interactive' }, file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const [hook] = useLauncher({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: "'cat'; echo \"$AGENTHUB_MODE ${EXTRA:-none}\"; exit 2" }] }] } }, { RUNTIME: dir }).hooks.PreToolUse[0].hooks;
  const result = spawnSync(hook.command, hook.args, { input: 'payload ', encoding: 'utf8', env: { AGENTHUB_MODE: 'other', EXTRA: '1', PATH: '/nowhere', BASH_ENV: '/nowhere' } });
  assert.equal(result.stdout, 'payload interactive none\n');
  assert.equal(result.status, 2);
});

test('without the values a tool call is refused and other events only fail', () => {
  const dir = folder(); copy(dir);
  const run = event => spawnSync(process.execPath, [path.join(dir, 'claude/own-hook.mjs'), event, 'echo ran'], { encoding: 'utf8' });
  assert.equal(run('PreToolUse').status, 2);
  assert.equal(run('PreToolUse').stdout, '');
  assert.match(run('PreToolUse').stderr, /ENOENT/);
  assert.equal(run('Stop').status, 1);
});

test('the Node of every image can replace itself with a hook', () => {
  for (const agent of ['claude', 'codex', 'cursor', 'openclaw', 'opencode']) {
    const [, major] = /^FROM node:(\d+)-bookworm-slim$/m.exec(fs.readFileSync(path.join(runtime, agent, 'Dockerfile'), 'utf8'));
    assert.ok(Number(major) >= 24, agent);
  }
  // A custom image runs a copy of it, not its own.
  const copies = fs.readFileSync(path.join(runtime, '../backend/Services/AgentPodSpecFactory.cs'), 'utf8');
  assert.equal(copies.split('cp /usr/local/bin/node /opt/agenthub/bin/node').length - 1, 5);
  assert.equal(typeof process.execve, 'function');
});

test('a project cannot switch the hooks of the session off', () => {
  assert.equal(require('../../claude/provider-address').settings({}).disableAllHooks, false);
});
