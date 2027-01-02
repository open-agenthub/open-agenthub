'use strict';

const HOME = require('./own-home');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const driver = require('../../opencode/driver');
const { validateDriver } = require('../../common/driver-contract');
const { assertTaskIsText } = require('../../common/prompt-argument');
const RUN = path.join(__dirname, '..', '..', 'opencode', 'run-task.sh');

function environment(overrides = {}) {
  return {
    HOME, AGENTHUB_MODE: 'interactive', AGENTHUB_PROMPT: '', AGENTHUB_RESUME: '0',
    AGENTHUB_STATE_RESTORED: '0', ...overrides
  };
}

test('OpenCode driver satisfies the provider state contract', () => {
  assert.equal(validateDriver(driver), driver);
  assert.equal(driver.name, 'OpenCode');
  assert.equal(driver.stateDir, '.opencode');
  // Pinned from OpenCode 1.18.34: $XDG_DATA_HOME/opencode/auth.json, linked to ~/.opencode.
  assert.equal(driver.authFilename, 'auth.json');
  assert.deepEqual(driver.stateExcludes, ['.opencode/mcp-auth.json', '.opencode/log', '.opencode/bin']);
});

test('an interrupt is two Escapes: OpenCode 1.18.35 stops a working turn on the second only', () => {
  assert.deepEqual(driver.interruptKeys, ['\x1b', '\x1b']);
});

test('prepare scopes OPENCODE_API_KEY to the agent child', () => {
  const env = environment({ OPENCODE_API_KEY: 'secret' });
  assert.deepEqual(driver.prepare(env), { childEnv: { OPENCODE_API_KEY: 'secret' } });
  assert.equal(env.OPENCODE_API_KEY, undefined);
  assert.equal(driver.prepare(environment()), undefined);
});

test('interactive start hands the prompt to the TUI', () => {
  assert.deepEqual(driver.buildCommand(environment(), true), { cmd: 'opencode', args: [] });
  assert.deepEqual(driver.buildCommand(environment({ AGENTHUB_PROMPT: 'fix it' }), true),
    { cmd: 'opencode', args: ['--prompt=fix it'] });
});

test('interactive resume continues the last session without replaying the prompt', () => {
  const command = driver.buildCommand(environment({
    AGENTHUB_PROMPT: 'fix it', AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1'
  }), true);
  assert.deepEqual(command, { cmd: 'opencode', args: ['--continue'] });
  assert.equal(driver.isResumeCommand(command), true);
});

test('resume needs restored state and permission to resume', () => {
  const env = environment({ AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '0' });
  assert.deepEqual(driver.buildCommand(env, true).args, []);
  const restored = environment({ AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1' });
  assert.deepEqual(driver.buildCommand(restored, false).args, []);
});

test('subscription login runs in the PTY before the TUI', () => {
  const command = driver.buildCommand(environment({ AGENTHUB_OPENCODE_LOGIN: '1', AGENTHUB_PROMPT: 'go' }), true);
  assert.equal(command.cmd, 'bash');
  assert.deepEqual(command.args, [path.join(__dirname, '..', '..', 'opencode', 'login.sh'), '--prompt=go']);
  assert.equal(driver.isResumeCommand(command), false);
});

test('unattended modes use opencode run without bypassing the policy plugin', () => {
  for (const mode of ['autonomous', 'scheduled']) {
    const command = driver.buildCommand(environment({ AGENTHUB_MODE: mode, AGENTHUB_PROMPT: 'task' }), true);
    assert.deepEqual(command, { cmd: 'bash', args: [RUN], taskOnStdin: true });
    // --auto (and its aliases) would approve whatever the plugin let through *and* anything it
    // never saw; approval belongs to the plugin alone.
    assert.ok(!command.args.some(arg => /auto|yolo|skip-permissions/.test(arg)));
  }
  const resumed = driver.buildCommand(environment({
    AGENTHUB_MODE: 'autonomous', AGENTHUB_PROMPT: 'task', AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1'
  }), true);
  assert.deepEqual(resumed.args, [RUN, '--continue']);
  assert.equal(driver.isResumeCommand(resumed), true);
});

test('only an explicit missing session counts as a failed resume', () => {
  assert.equal(driver.isMissingResume('Error: Session not found', 1), true);
  assert.equal(driver.isMissingResume('Error: Session not found', 0), false);
  assert.equal(driver.isMissingResume('Invalid API key.', 1), false);
});

// A login swapped in by the hub (PUT /agenthub/credentials) lands in the one auth.json the
// entrypoint links OpenCode's data directory to, and the restart that follows regenerates the
// config once, so the default model follows the new login instead of the previous provider's.
test('installCredential writes the hub file and the next start refreshes the config once', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-install-'));
  const env = environment({ HOME: root, OPENCODE_AUTH_FILE: path.join(root, '.opencode', 'auth.json') });
  const { credentialTarget } = require('../../common/credential-install');
  const target = credentialTarget(env, driver);
  assert.equal(target, env.OPENCODE_AUTH_FILE);

  const body = Buffer.from(JSON.stringify({ 'opencode-go': { type: 'api', key: 'k2' } }));
  assert.equal(driver.validCredential(body), true);
  assert.equal(driver.validCredential(Buffer.from('{}')), false);
  driver.installCredential(env, body, target, fs);
  assert.deepEqual(fs.readFileSync(target), body);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);

  // What restartAgent sets before the agent is started again.
  env.AGENTHUB_RESUME = '1';
  env.AGENTHUB_STATE_RESTORED = '1';
  const refresh = path.join(__dirname, '..', '..', 'opencode', 'refresh-config.sh');
  const restarted = driver.buildCommand(env, true);
  assert.deepEqual(restarted, { cmd: 'bash', args: [refresh, '--continue'] });
  assert.equal(driver.isResumeCommand(restarted), true);
  // A later crash restart does not list the catalogue again.
  assert.deepEqual(driver.buildCommand(env, true), { cmd: 'opencode', args: ['--continue'] });

  driver.installCredential({ ...env, AGENTHUB_MODE: 'autonomous' }, body, target, fs);
  const unattended = { ...env, AGENTHUB_MODE: 'autonomous', AGENTHUB_PROMPT: 'task', AGENTHUB_OPENCODE_REFRESH_CONFIG: '1' };
  assert.deepEqual(driver.buildCommand(unattended, true).args, [refresh, RUN, '--continue']);
});

test('an unattended run gets its task on standard input as it is, and nowhere else', t => {
  const os = require('node:os'), { spawnSync } = require('node:child_process');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-task-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'opencode'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$SEEN.args"\ncat > "$SEEN.task"\n', { mode: 0o755 });
  const seen = path.join(bin, 'seen');
  for (const task of ['42', 'fix 3 bugs', 'say "hi" to {"a": "b c"}', '  two  spaces ', 'one\ntwo\n', '--help', 'it\'s $HOME `id` \\ %s', '']) {
    for (const [refresh, resumed] of [['', '0'], ['', '1'], ['1', '0'], ['1', '1']]) {
      const env = environment({ PATH: bin + ':' + process.env.PATH, HOME: bin, SEEN: seen, AGENTHUB_MODE: 'autonomous', AGENTHUB_PROMPT: task,
        AGENTHUB_RESUME: resumed, AGENTHUB_STATE_RESTORED: resumed, AGENTHUB_OPENCODE_REFRESH_CONFIG: refresh, AGENTHUB_OPENCODE_CONFIG: path.join(bin, 'config.json') });
      const command = driver.buildCommand(env, true);
      // A shell that prints each command must not print the task.
      const run = spawnSync(command.cmd, command.args, { env: { ...env, SHELLOPTS: 'xtrace' }, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(fs.readFileSync(seen + '.task', 'utf8'), task);
      assert.equal(fs.readFileSync(seen + '.args', 'utf8'), resumed === '1' ? 'run\n--continue\n' : 'run\n');
      // A very short one can stand in the name of the folder by chance.
      if (task.length > 4) assert.ok(!(command.args.join(' ') + run.stdout + run.stderr).includes(task), run.stderr);
    }
  }
});

test('another version than the image has does not start, before a sign-in or a resume either', t => {
  const os = require('node:os'), { spawnSync } = require('node:child_process');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-version-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const installed = text => fs.writeFileSync(path.join(bin, 'opencode'), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  const start = more => driver.buildCommand({ PATH: bin + ':/usr/bin:/bin', OPENCODE_VERSION: '1.19.6', AGENTHUB_MODE: 'interactive', ...more }, true);
  installed('echo 1.19.6');
  assert.deepEqual(start(), { cmd: 'opencode', args: [] });
  for (const [text, shown] of [['echo opencode v2.7.0', 'opencode v2.7.0'], ['echo 1.19.7', '1.19.7'], ['exit 1', 'an unknown one']]) {
    installed(text);
    for (const more of [{}, { AGENTHUB_OPENCODE_LOGIN: '1' }, { AGENTHUB_MODE: 'autonomous', AGENTHUB_PROMPT: 'go' }, { AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1' }]) {
      const command = start(more), run = spawnSync(command.cmd, command.args, { encoding: 'utf8' });
      assert.deepEqual([run.status, run.stdout, driver.isResumeCommand(command)], [1, '', false]);
      assert.ok(run.stderr.startsWith(`OpenCode does not start: this session needs version 1.19.6, but ${shown} is installed. `), run.stderr);
    }
  }
  // The look at the command before a start does not ask, so a start asks once.
  const asked = path.join(bin, 'asked');
  installed(`echo x >> ${asked}; echo 1.19.6`);
  assertTaskIsText(driver, { PATH: bin + ':/usr/bin:/bin', OPENCODE_VERSION: '1.19.6', AGENTHUB_MODE: 'interactive' }, false);
  assert.equal(fs.existsSync(asked), false);
  start(); start();
  assert.equal(fs.readFileSync(asked, 'utf8'), 'x\nx\n');
  // A custom image does not name a version.
  assert.equal(start({ OPENCODE_VERSION: '' }).cmd, 'opencode');
});
