'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const runtimeDir = path.join(__dirname, '..', '..');
const driver = require('../../codex/driver');
const emptyCodexHome = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'codex-driver-test-'));
test.after(() => fs.rmSync(emptyCodexHome, { recursive: true, force: true }));

function environment(overrides = {}) {
  return {
    CODEX_HOME: emptyCodexHome,
    AGENTHUB_MODE: 'interactive', AGENTHUB_PROMPT: '', AGENTHUB_RESUME: '0',
    AGENTHUB_STATE_RESTORED: '0', ...overrides
  };
}

test('Codex driver exposes the provider state contract', () => {
  assert.equal(driver.name, 'Codex');
  assert.equal(driver.stateDir, '.codex');
  assert.equal(driver.authFilename, 'auth.json');
  assert.deepEqual(driver.attachmentCapabilities, {
    nativeImages: false,
    localImagePaths: true,
    mcpImages: true
  });
  assert.equal(typeof driver.prepare, 'function');
});

test('Codex state archive leaves out the growing TUI log and scratch dirs, but keeps the transcripts', () => {
  const { validateDriver } = require('../../common/driver-contract');
  assert.doesNotThrow(() => validateDriver(driver));
  assert.deepEqual(driver.stateExcludes, ['.codex/log', '.codex/tmp', '.codex/.tmp',
    '.codex/packages', '.codex/app-server-daemon', '.codex/agenthub-active', '.codex/config.toml*']);
  assert.ok(!driver.stateExcludes.some(entry => entry.startsWith('.codex/sessions')));
});

test('Codex interactive fresh and restored commands use only explicit resume shapes', () => {
  assert.deepEqual(driver.buildCommand(environment(), true), { cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never'] });
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1'
  }), true), { cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'resume', '--last'] });
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1'
  }), false), { cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never'] });
});

test('Codex interactive session starts on its prompt, except when resuming', () => {
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_PROMPT: 'triage the failing build'
  }), true), { cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', '--', 'triage the failing build'] });

  // `resume` is a subcommand, so a trailing prompt there would not parse — and the restored
  // thread already contains the task.
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_PROMPT: 'triage the failing build',
    AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1'
  }), true), { cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'resume', '--last'] });

  const deviceLogin = path.join(runtimeDir, 'codex', 'device-login.sh');
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_CODEX_DEVICE_AUTH: '1', AGENTHUB_PROMPT: 'triage the failing build'
  }), true), { cmd: 'bash', args: [deviceLogin, '--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', '--', 'triage the failing build'] });
  assert.equal(driver.isResumeCommand({
    cmd: 'bash', args: [deviceLogin, '--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', '--', 'triage the failing build']
  }), false);
});

test('Codex device login runs inside the agent PTY before the interactive CLI', () => {
  const deviceLogin = path.join(runtimeDir, 'codex', 'device-login.sh');
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_CODEX_DEVICE_AUTH: '1'
  }), true), { cmd: 'bash', args: [deviceLogin, '--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never'] });
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_CODEX_DEVICE_AUTH: '1',
    AGENTHUB_RESUME: '1',
    AGENTHUB_STATE_RESTORED: '1'
  }), true), { cmd: 'bash', args: [deviceLogin, '--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'resume', '--last'] });
  assert.equal(driver.isResumeCommand({
    cmd: 'bash', args: [deviceLogin, '--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'resume', '--last']
  }), true);

  const script = fs.readFileSync(deviceLogin, 'utf8');
  assert.match(script, /if \[ ! -f "\$CODEX_HOME\/auth\.json" \]; then\s+codex login --device-auth\s+fi/);
  assert.match(script, /^exec codex "\$@"$/m);
  const entrypoint = fs.readFileSync(path.join(runtimeDir, 'codex', 'entrypoint.sh'), 'utf8');
  assert.doesNotMatch(entrypoint, /^\s*codex login --device-auth$/m);
  assert.match(entrypoint, /export AGENTHUB_CODEX_DEVICE_AUTH=1/);
});

test('Codex autonomous and scheduled commands use pinned exec flags and valid resume ordering', () => {
  const flags = ['--sandbox', 'danger-full-access', '--json', '--dangerously-bypass-hook-trust', '--skip-git-repo-check'];
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_MODE: 'autonomous', AGENTHUB_PROMPT: 'fix it'
  }), true), { cmd: 'codex', args: ['exec', ...flags, '--', 'fix it'] });
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_MODE: 'scheduled', AGENTHUB_PROMPT: 'report',
    AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1'
  }), true), { cmd: 'codex', args: ['exec', ...flags, 'resume', '--last', '--', 'report'] });
});

test('Codex interactive commands run the TUI in-process, without the app-server daemon', () => {
  for (const env of [environment(), environment({ AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1' }),
    environment({ AGENTHUB_CODEX_DEVICE_AUTH: '1' })]) {
    assert.ok(driver.buildCommand(env, true).args.includes('--no-daemon'));
  }
  // exec has no daemon and rejects the flag.
  assert.ok(!driver.buildCommand(environment({ AGENTHUB_MODE: 'autonomous' }), true).args.includes('--no-daemon'));
  // A resume without the daemon flag is not a shape this driver builds.
  assert.equal(driver.isResumeCommand({ cmd: 'codex', args: ['--no-alt-screen', 'resume', '--last'] }), false);
});

test('Codex resume recognition rejects fresh and merely resume-like commands', () => {
  assert.equal(driver.isResumeCommand({ cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'resume', '--last'] }), true);
  assert.equal(driver.isResumeCommand({ cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'resume later'] }), false);
  assert.equal(driver.isResumeCommand({
    cmd: 'codex', args: ['exec', '--sandbox', 'danger-full-access', '--json',
      '--dangerously-bypass-hook-trust', '--skip-git-repo-check', 'resume', '--last', '--', 'prompt']
  }), true);
  assert.equal(driver.isResumeCommand({ cmd: 'codex', args: ['exec', 'resume later'] }), false);
  assert.equal(driver.isResumeCommand({
    cmd: 'bash', args: [path.join(runtimeDir, 'codex', 'device-login.sh')]
  }), false);
  assert.equal(driver.isResumeCommand({ cmd: 'other', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'resume', '--last'] }), false);
  assert.equal(driver.isResumeCommand({ cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never'] }), false);
});

function codexHomeFixture() {
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'agenthub-codex-'));
  return { home, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

function writeRollout(home, id, mtimeMs, meta = true) {
  const dir = path.join(home, 'sessions', '2026', '10', '10');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-2026-10-10T10-00-00-' + id + '.jsonl');
  const first = meta
    ? JSON.stringify({ timestamp: 't', type: 'session_meta', payload: { id, cwd: '/workspace/repo' } })
    : '{"type":"response_item","payload":{}}';
  fs.writeFileSync(file, first + '\n{"type":"response_item","payload":{"type":"message"}}\n');
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

const THREAD_A = '11111111-1111-4111-8111-111111111111';
const THREAD_B = '22222222-2222-4222-8222-222222222222';

test('Codex discovers the rollout written after launch and remembers its thread id', () => {
  const { home, cleanup } = codexHomeFixture();
  try {
    const env = environment({ CODEX_HOME: home });
    const launchedAt = 1_700_000_000_000;
    // A thread left behind by a shell-tab `codex` before this launch is not the session.
    writeRollout(home, THREAD_A, launchedAt - 60_000);
    assert.equal(driver.findTranscript({ env, fs, launchedAt }), null);

    const current = writeRollout(home, THREAD_B, launchedAt + 5_000);
    assert.equal(driver.findTranscript({ env, fs, launchedAt }), current);
    assert.equal(fs.readFileSync(path.join(home, driver.THREAD_ID_FILE), 'utf8').trim(), THREAD_B);

    // A file without session_meta is not a thread, whatever its name says.
    const bogus = writeRollout(home, '33333333-3333-4333-8333-333333333333', launchedAt + 9_000, false);
    assert.notEqual(driver.findTranscript({ env, fs, launchedAt }), bogus);
  } finally {
    cleanup();
  }
});

test('Codex resumes by the remembered thread id and finds that rollout again, newest-wins otherwise', () => {
  const { home, cleanup } = codexHomeFixture();
  try {
    const env = environment({ CODEX_HOME: home, AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1' });
    assert.deepEqual(driver.buildCommand(env, true), { cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'resume', '--last'] });

    fs.writeFileSync(path.join(home, driver.THREAD_ID_FILE), THREAD_A + '\n');
    assert.deepEqual(driver.buildCommand(env, true), { cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'resume', THREAD_A] });
    assert.deepEqual(driver.buildCommand(environment({
      CODEX_HOME: home, AGENTHUB_MODE: 'autonomous', AGENTHUB_PROMPT: 'go',
      AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1'
    }), true), {
      cmd: 'codex',
      args: ['exec', '--sandbox', 'danger-full-access', '--json', '--dangerously-bypass-hook-trust', '--skip-git-repo-check',
        'resume', THREAD_A, '--', 'go']
    });
    assert.equal(driver.isResumeCommand({ cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'resume', THREAD_A] }), true);
    assert.equal(driver.isResumeCommand({ cmd: 'codex', args: ['resume', 'not-an-id'] }), false);

    // The remembered id wins over anything newer: that is the whole point of recording it.
    const mine = writeRollout(home, THREAD_A, 1_000);
    writeRollout(home, THREAD_B, 2_000);
    assert.equal(driver.findTranscript({ env, fs, launchedAt: 3_000 }), mine);

    // A corrupt id file is ignored rather than passed to the CLI.
    fs.writeFileSync(path.join(home, driver.THREAD_ID_FILE), 'garbage; rm -rf /\n');
    assert.deepEqual(driver.buildCommand(env, true), { cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'resume', '--last'] });
  } finally {
    cleanup();
  }
});

test('Codex missing-resume fallback requires representative missing-state output', () => {
  assert.equal(driver.isMissingResume('No saved session found to resume', 1, 20_000), true);
  assert.equal(driver.isMissingResume('No session found with id abc', 1, 20_000), true);
  assert.equal(driver.isMissingResume('network failure', 1, 1), false);
  assert.equal(driver.isMissingResume('No saved session found to resume', 0, 1), false);
});

test('Codex prepare scopes CODEX_API_KEY to the agent child in every mode', () => {
  const env = environment({ AGENTHUB_MODE: 'autonomous', CODEX_API_KEY: 'synthetic-key' });
  const result = driver.prepare(env);
  assert.equal(env.CODEX_API_KEY, undefined);
  assert.deepEqual(result, { childEnv: { CODEX_API_KEY: 'synthetic-key' } });

  // An autonomous run converted to interactive keeps its API-key auth. The key used to be
  // dropped here for interactive sessions on the assumption that those are subscription logins;
  // when it reaches the driver it is the only credential the session has.
  const interactive = environment({ CODEX_API_KEY: 'synthetic-key' });
  assert.deepEqual(driver.prepare(interactive), { childEnv: { CODEX_API_KEY: 'synthetic-key' } });
  assert.equal(interactive.CODEX_API_KEY, undefined);

  // The usual interactive case: the entrypoint logged in with the key and unset it.
  const subscription = environment();
  assert.equal(driver.prepare(subscription), undefined);
});

test('Codex continues a converted autonomous run as the same thread in the TUI', () => {
  // docs/session-mode-conversion.md: the autonomous exec recorded its thread id into the state
  // archive; the interactive resume after conversion names that thread and carries no prompt.
  const { home, cleanup } = codexHomeFixture();
  try {
    const autonomous = driver.buildCommand(environment({
      CODEX_HOME: home, AGENTHUB_MODE: 'autonomous', AGENTHUB_PROMPT: 'triage the failing build'
    }), true);
    assert.equal(autonomous.args[0], 'exec');
    assert.equal(autonomous.args.at(-1), 'triage the failing build');

    writeRollout(home, THREAD_A, 2_000);
    driver.findTranscript({ env: environment({ CODEX_HOME: home }), fs, launchedAt: 1_000 });

    const converted = driver.buildCommand(environment({
      CODEX_HOME: home, AGENTHUB_MODE: 'interactive', AGENTHUB_PROMPT: 'triage the failing build',
      AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1'
    }), true);
    assert.deepEqual(converted, { cmd: 'codex', args: ['--no-alt-screen', '--no-daemon', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'resume', THREAD_A] });
    assert.ok(!converted.args.includes('triage the failing build'));
    assert.equal(driver.isResumeCommand(converted), true);
  } finally {
    cleanup();
  }
});

test('Codex entrypoint owns config, auth mode, watcher, and stale-auth ordering', () => {
  const entrypoint = fs.readFileSync(path.join(runtimeDir, 'codex', 'entrypoint.sh'), 'utf8');
  assert.match(entrypoint, /export AGENTHUB_STATE_DIR=\.codex/);
  assert.match(entrypoint, /source "\$COMMON_ENTRYPOINT"/);
  assert.match(entrypoint, /CODEX_HOME="\$\{CODEX_HOME:-\$HOME\/\.codex\}"/);
  assert.match(entrypoint, /cli_auth_credentials_store = "file"/);
  assert.match(entrypoint, /rm -f "\$CODEX_HOME\/auth\.json"/);
  assert.match(entrypoint, /\/secrets\/codex\/auth\.json/);
  assert.match(entrypoint, /chmod 600 "\$CODEX_HOME\/auth\.json"/);
  assert.match(entrypoint, /printf '%s\\n' "\$CODEX_API_KEY" \| codex login --with-api-key/);
  assert.match(entrypoint, /unset CODEX_API_KEY/);
  assert.match(entrypoint, /AGENTHUB_CODEX_DEVICE_AUTH/);
  assert.match(entrypoint, /AGENTHUB_AUTH_MODE/);
  assert.match(entrypoint, /subscription\)/);
  assert.match(entrypoint, /apikey\)/);
  assert.match(entrypoint, /CODEX_API_KEY is required/);
  assert.match(entrypoint, /auth-watcher\.js/);
  assert.match(entrypoint, /AGENTHUB_CODEX_AUTH_EXPECT_CREATE/);
  assert.match(entrypoint, /AGENTHUB_CODEX_AUTH_BASELINE_SHA256/);
  assert.match(entrypoint, /mcp-config\.js/);
  assert.match(entrypoint, /AGENTHUB_DRIVER="\$RUNTIME\/codex\/driver\.js"/);
  assert.ok(entrypoint.indexOf('source "$COMMON_ENTRYPOINT"') < entrypoint.indexOf('rm -f "$CODEX_HOME/auth.json"'));
  assert.ok(entrypoint.indexOf('rm -f "$CODEX_HOME/auth.json"') < entrypoint.indexOf('/secrets/codex/auth.json'));
  assert.ok(entrypoint.indexOf('cp /secrets/codex/auth.json') <
    entrypoint.indexOf('AUTH_BASELINE_SHA256="$(node -e'));
  assert.ok(entrypoint.indexOf('AUTH_BASELINE_SHA256="$(node -e') <
    entrypoint.indexOf('node "$RUNTIME/codex/auth-watcher.js"'));
});

test('Codex image pins CLI and preserves custom-image injection paths', () => {
  const dockerfile = fs.readFileSync(path.join(runtimeDir, 'codex', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY common\s+\/opt\/session-agent\/common/);
  assert.match(dockerfile, /COPY codex\s+\/opt\/session-agent\/codex/);
  assert.match(dockerfile, /COPY codex\/entrypoint\.sh\s+\/usr\/local\/bin\/entrypoint\.sh/);
  // Asserts the pinning mechanism, not the number — update-agent-runtimes.yml rewrites
  // the ARG, and a literal version here would fail on every bump.
  assert.match(dockerfile, /ARG CODEX_VERSION=\d+\.\d+\.\d+/);
  assert.match(dockerfile, /npm install -g @openai\/codex@\$\{CODEX_VERSION\}/);
  assert.match(dockerfile, /codex --version 2>&1 \| grep -Fq "\$CODEX_VERSION"/);
  assert.match(dockerfile, /test -x \/usr\/local\/bin\/node/);
  assert.match(dockerfile, /test -x \/usr\/local\/bin\/codex/);
  // The app-server daemon behind `codex resume` needs `ps`; the slim base does not ship it.
  assert.match(dockerfile, /apt-get install[^&]*\bprocps\b/);
  assert.doesNotMatch(dockerfile, /@anthropic-ai/);
});

test('Codex follows the launched process marker instead of a remembered old thread', () => {
  const home = fs.mkdtempSync('/tmp/agenthub-codex-switch-');
  const id = '22222222-2222-2222-2222-222222222222';
  const root = path.join(home, '.codex');
  fs.mkdirSync(path.join(root, 'agenthub-active'), { recursive: true });
  fs.writeFileSync(path.join(root, driver.THREAD_ID_FILE), '11111111-1111-1111-1111-111111111111\n');
  const file = path.join(root, 'sessions', 'rollout-new-' + id + '.jsonl');
  fs.writeFileSync(path.join(root, 'agenthub-active', '42.json'), JSON.stringify({ id, file, cwd: '/workspace/repo', at: 1000 }));
  assert.equal(driver.findTranscript({ env: { HOME: home }, fs, pid: 42, cwd: '/workspace/repo', launchedAt: 900 }), file);
  assert.equal(fs.readFileSync(path.join(root, driver.THREAD_ID_FILE), 'utf8').trim(), id);
  fs.rmSync(home, { recursive: true, force: true });
});

test('Codex clear confirmation rejects an old conversation or a menu with the composer', () => {
  const welcome = ['  >_ Codex (v0.160.0)', '  How is life between the brackets?', '› Ask Codex to do anything'];
  assert.equal(driver.contextClearScreen(welcome), true);
  assert.equal(driver.contextClearScreen([...welcome, '› previous task']), false);
  assert.equal(driver.contextClearScreen(['› Ask Codex to do anything']), false);
  assert.equal(driver.contextClearScreen(['  >_ Codex', '› /model']), false);
});

test('a resumed Codex thread is moved to the session\'s model, and the command still reads as a resume', () => {
  // 0.167.0 answers a resumed thread on the model recorded in it, whatever config.toml says;
  // only --model moves it (docs/design/live-model-switch.md).
  const env = { AGENTHUB_MODE: 'interactive', AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1',
    AGENTHUB_MODEL_NAME: 'gpt-6-luna', CODEX_HOME: '/nonexistent' };
  const tui = driver.buildCommand({ ...env }, true);
  assert.deepEqual(tui.args.slice(-4), ['resume', '--last', '--model', 'gpt-6-luna']);
  assert.equal(driver.isResumeCommand(tui), true);
  const exec = driver.buildCommand({ ...env, AGENTHUB_MODE: 'autonomous', AGENTHUB_PROMPT: 'report' }, true);
  assert.deepEqual(exec.args.slice(-6), ['resume', '--last', '--model', 'gpt-6-luna', '--', 'report']);
  assert.equal(driver.isResumeCommand(exec), true);
  // A fresh start passes it too: config.toml holds the model the pod started on, and a live switch
  // since then (#478) is newer. Without a model the command is as before.
  const fresh = driver.buildCommand({ ...env, AGENTHUB_RESUME: '0', AGENTHUB_PROMPT: 'task' }, true);
  assert.deepEqual(fresh.args.slice(-4), ['--model', 'gpt-6-luna', '--', 'task']);
  assert.equal(driver.isResumeCommand(fresh), false);
  assert.equal(driver.buildCommand({ ...env, AGENTHUB_RESUME: '0', AGENTHUB_MODEL_NAME: '' }, true).args.includes('--model'), false);
  assert.equal(driver.isResumeCommand({ cmd: 'codex', args: [...tui.args.slice(0, -1)] }), false);
});

test('strict native resume binds an archive pointer to the committed conversation', () => {
  const home=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'codex-strict-resume-'));
  const committed='11111111-1111-4111-8111-111111111111';
  const other='22222222-2222-4222-8222-222222222222';
  try{
    const sessions=path.join(home,'sessions');fs.mkdirSync(sessions);
    const expected=path.join(sessions,'rollout-'+committed+'.jsonl');
    fs.writeFileSync(expected,JSON.stringify({type:'session_meta',payload:{id:committed}})+'\n');
    fs.writeFileSync(path.join(sessions,'rollout-'+other+'.jsonl'),JSON.stringify({type:'session_meta',payload:{id:other}})+'\n');
    fs.writeFileSync(path.join(home,driver.THREAD_ID_FILE),other+'\n');
    fs.writeFileSync(path.join(home,'agenthub-native-checkpoint.json'),JSON.stringify({version:1,baseNativeId:committed,nativeId:committed}));
    const env=environment({CODEX_HOME:home,AGENTHUB_REQUIRE_NATIVE_RESUME:'1',AGENTHUB_STATE_RESTORED:'1',AGENTHUB_RESUME:'1',AGENTHUB_NATIVE_SESSION_ID:committed});
    driver.prepare(env);
    assert.equal(driver.buildCommand(env,true).args.at(-1),committed);
    assert.equal(driver.findTranscript({env,fs,launchedAt:Date.now()}),expected);
  }finally{fs.rmSync(home,{recursive:true,force:true});}
});

test('strict native resume never discovers another recent rollout when the committed one is missing', () => {
  const home=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'codex-strict-resume-'));
  const committed='11111111-1111-4111-8111-111111111111';
  const other='22222222-2222-4222-8222-222222222222';
  try{
    fs.mkdirSync(path.join(home,'sessions'));
    fs.writeFileSync(path.join(home,'sessions','rollout-'+other+'.jsonl'),JSON.stringify({type:'session_meta',payload:{id:other}})+'\n');
    fs.writeFileSync(path.join(home,driver.THREAD_ID_FILE),committed+'\n');
    const env=environment({CODEX_HOME:home,AGENTHUB_REQUIRE_NATIVE_RESUME:'1',AGENTHUB_STATE_RESTORED:'1',AGENTHUB_RESUME:'1',AGENTHUB_NATIVE_SESSION_ID:committed});
    driver.prepare(env);
    assert.equal(driver.findTranscript({env,fs,launchedAt:Date.now()}),null);
    assert.throws(()=>driver.prepare({...env,AGENTHUB_NATIVE_SESSION_ID:''}),/committed native conversation identity is unavailable/);
  }finally{fs.rmSync(home,{recursive:true,force:true});}
});

test('native checkpoints preserve explicit context changes and legacy clear pointers', () => {
  const checkpoint=require('../../common/native-checkpoint');
  const home=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'codex-checkpoint-clear-'));
  const original='11111111-1111-4111-8111-111111111111';
  const cleared='22222222-2222-4222-8222-222222222222';
  try{
    fs.writeFileSync(path.join(home,driver.THREAD_ID_FILE),cleared+'\n');
    const env=environment({CODEX_HOME:home,AGENTHUB_REQUIRE_NATIVE_RESUME:'1',AGENTHUB_STATE_RESTORED:'1',AGENTHUB_RESUME:'1',AGENTHUB_NATIVE_SESSION_ID:original});
    driver.prepare(env);
    assert.equal(driver.buildCommand(env,true).args.at(-1),cleared,'legacy explicit clears must not restore the original context');
    checkpoint.save(env,home,fs,cleared);
    fs.writeFileSync(path.join(home,driver.THREAD_ID_FILE),original+'\n');
    driver.prepare(env);
    assert.equal(driver.buildCommand(env,true).args.at(-1),cleared,'checkpointed active context wins over a stale pointer');
    assert.equal(checkpoint.read(home,fs).baseNativeId,original);
    assert.throws(()=>driver.prepare({...env,AGENTHUB_NATIVE_SESSION_ID:'33333333-3333-4333-8333-333333333333'}),/does not match/);
    fs.writeFileSync(path.join(home,checkpoint.FILE),'{');
    assert.throws(()=>driver.prepare(env),/metadata is invalid/);
  }finally{fs.rmSync(home,{recursive:true,force:true});}
});
