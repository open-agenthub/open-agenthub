'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const START = require('node:path').join(__dirname, '..', '..', 'openclaw', 'start.sh');
const runtimeDir = path.join(__dirname, '..', '..');
const driver = require('../../openclaw/driver');

function environment(overrides = {}) {
  return {
    AGENTHUB_MODE: 'interactive', AGENTHUB_PROMPT: '', AGENTHUB_RESUME: '0',
    AGENTHUB_STATE_RESTORED: '0', ...overrides
  };
}

test('OpenClaw driver exposes the provider state contract', () => {
  assert.equal(driver.name, 'OpenClaw');
  assert.equal(driver.stateDir, '.openclaw');
  // Pinned from OpenClaw 2026.7.1-2: auth-profiles.json (logical JSON / SQLite store_json).
  assert.equal(driver.authFilename, 'auth-profiles.json');
  assert.deepEqual(driver.attachmentCapabilities, {
    nativeImages: false,
    localImagePaths: true,
    mcpImages: true
  });
  assert.deepEqual(driver.stateExcludes.filter(entry => !entry.includes('/codex-home/')), [
    '.openclaw/agents/main/agent/auth-profiles.json',
    '.openclaw/agents/main/agent/openclaw-agent.sqlite',
    '.openclaw/agents/main/agent/openclaw-agent.sqlite-wal',
    '.openclaw/agents/main/agent/openclaw-agent.sqlite-shm',
    '.openclaw/agents/*/agent/auth-profiles.json',
    '.openclaw/agents/*/agent/openclaw-agent.sqlite',
    '.openclaw/agents/*/agent/openclaw-agent.sqlite-wal',
    '.openclaw/agents/*/agent/openclaw-agent.sqlite-shm',
    '.openclaw/media/agenthub',
    '.openclaw/openclaw.json.bak*'
  ]);
  assert.equal(typeof driver.prepare, 'function');
});

test('files that OpenClaw writes again at its start are not saved, and removed if an older save has them', t => {
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'openclaw-list-')), state = path.join(home, '.openclaw');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const again = ['auth.json', '.credentials.json', '.auth.json.12.tmp', 'config.toml', 'logs_2.sqlite', 'logs_2.sqlite-wal', 'log/a.log', '.tmp/a', 'shell_snapshots/a.sh'], kept = ['sessions/2027/rollout-a.jsonl', 'state_5.sqlite', 'sessions/auth.json.txt'];
  const places = ['agents/main', 'agents/second', '.agenthub-left-out/agents/main'].map(place => path.join(state, place, 'agent/codex-home'));
  for (const place of places) for (const name of [...again, ...kept]) { fs.mkdirSync(path.dirname(path.join(place, name)), { recursive: true }); fs.writeFileSync(path.join(place, name), again.includes(name) ? 'WRITTEN-AGAIN' : 'thread'); }
  const { execFileSync } = require('node:child_process'), file = path.join(home, 'state.tgz');
  execFileSync('/bin/sh', ['-c', require('../../common/state-archive').archiveScript(driver), 'sh', file], { cwd: home });
  assert.ok(!require('node:zlib').gunzipSync(fs.readFileSync(file)).includes('WRITTEN-AGAIN'));
  const saved = execFileSync('tar', ['tzf', file], { encoding: 'utf8' });
  for (const place of places) for (const name of kept) assert.ok(saved.includes(path.relative(home, path.join(place, name)) + '\n'), name);
  const scrub = /^rm -f "\$OPENCLAW_AUTH_FILE"(?:.*\\\n)+.*$/m.exec(fs.readFileSync(path.join(runtimeDir, 'openclaw/entrypoint.sh'), 'utf8'))[0];
  execFileSync('bash', ['-euc', scrub], { env: { PATH: process.env.PATH, OPENCLAW_STATE_DIR: state, OPENCLAW_AUTH_FILE: path.join(state, 'auth-profiles.json') } });
  for (const place of places) { for (const name of ['auth.json', '.credentials.json']) assert.ok(!fs.existsSync(path.join(place, name))); for (const name of kept) assert.ok(fs.existsSync(path.join(place, name))); }
});

test('OpenClaw interactive starts local TUI without resume flags', () => {
  assert.deepEqual(driver.buildCommand(environment(), true), {
    cmd: 'bash', args: [START, 'tui', '--local'], startsCli: true
  });
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1'
  }), false), { cmd: 'bash', args: [START, 'tui', '--local'], startsCli: true });
});

function saved(t, rows = { main: { sessionId: 'native', updatedAt: 1 } }) {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'openclaw-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'agents/main/sessions');
  fs.mkdirSync(dir, { recursive: true });
  const index = {};
  for (const [name, row] of Object.entries(rows)) {
    index['agent:main:' + name] = row;
    if (row.sessionId !== 'gone')
      fs.writeFileSync(path.join(dir, row.sessionId + '.jsonl'), '{"type":"message"}\n');
  }
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify(index));
  return root;
}

test('older sessions with two chats keep both and reopen the latest conversation', t => {
  const root = saved(t, {
    main: { sessionId: 'latest', lastInteractionAt: 6 },
    other: { sessionId: 'old', lastInteractionAt: 4, updatedAt: 8 },
    missing: { sessionId: 'gone', updatedAt: 7 },
    'subagent:helper': { sessionId: 'child', updatedAt: 9 }
  });
  const env = environment({ OPENCLAW_STATE_DIR: root, AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1' });
  assert.equal(driver.buildCommand(env, true).args.at(-1), 'agent:main:main');
  const dir = path.join(root, 'agents/main/sessions');
  const index = path.join(dir, 'sessions.json');
  const rows = JSON.parse(fs.readFileSync(index));
  rows['agent:main:other'].lastInteractionAt = 10;
  fs.writeFileSync(index, JSON.stringify(rows));
  assert.equal(driver.buildCommand(env, true).args.at(-1), 'agent:main:other');
  assert.equal(fs.readdirSync(dir).filter(name => name.endsWith('.jsonl')).length, 3);
  env.TERMINATION_MESSAGE_PATH = path.join(root, 'reason');
  for (const broken of ['{"agent:main:one":{"sessionId":"gone","updatedAt":1}}', '{', '[]']) {
    fs.writeFileSync(index, broken);
    assert.throws(() => driver.buildCommand(env, true), /saved chat/);
    assert.match(fs.readFileSync(env.TERMINATION_MESSAGE_PATH, 'utf8'), /saved chat/);
  }
});

test('a pause before the first chat opens a terminal without resending the task', t => {
  const root = saved(t, { 'cron:job': { sessionId: 'other', updatedAt: 1 } });
  const env = environment({ OPENCLAW_STATE_DIR: root, AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1',
    AGENTHUB_PROMPT: 'original' });
  for (const remove of [false, true]) {
    if (remove) fs.unlinkSync(path.join(root, 'agents/main/sessions/sessions.json'));
    const command = driver.buildCommand(env, true);
    assert.deepEqual(command.args, [START, 'tui', '--local']);
    assert.match(command.notice, /no saved chat yet/);
  }
  env.OPENCLAW_STATE_DIR = saved(t, { 'über uns:mai': { sessionId: 'other', updatedAt: 2 } });
  assert.equal(driver.buildCommand(env, true).args.at(-1), 'agent:main:über uns:mai');
});

test('OpenClaw interactive session starts on its prompt, except when resuming', t => {
  const OPENCLAW_STATE_DIR = saved(t);
  // `tui --message` submits the task once the TUI is up and keeps it live, so an API-created
  // session is already working when a person opens it. `agent --message` would answer and exit,
  // leaving nothing to take over.
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_PROMPT: 'triage the failing build'
  }), true), {
    cmd: 'bash', args: [START, 'tui', '--local', '--message', 'triage the failing build'], startsCli: true
  });

  // The restored session already holds the task; sending it again would restart the work.
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_PROMPT: 'triage the failing build',
    OPENCLAW_STATE_DIR, AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1',
    AGENTHUB_CLAUDE_SESSION_ID: 'sess-1'
  }), true), { cmd: 'bash', args: [START, 'tui', '--local', '--session', 'agent:main:main'], startsCli: true });

  // A resume that was asked for but has no restored state is a fresh start, so the prompt applies.
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_PROMPT: 'triage the failing build',
    AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '0',
    AGENTHUB_CLAUDE_SESSION_ID: 'sess-1'
  }), true).args, [START, 'tui', '--local', '--message', 'triage the failing build']);

  const loginSh = path.join(runtimeDir, 'openclaw', 'login.sh');
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_OPENCLAW_LOGIN: '1', AGENTHUB_PROMPT: 'triage the failing build'
  }), true), {
    cmd: 'bash', args: [loginSh, 'tui', '--local', '--message', 'triage the failing build']
  });
  // --message must not be mistaken for a resume: that would skip the fresh-start path entirely.
  assert.equal(driver.isResumeCommand({
    cmd: 'bash', args: [START, 'tui', '--local', '--message', 'triage the failing build']
  }), false);
});

test('OpenClaw subscription login runs inside the agent PTY before the interactive TUI', t => {
  const OPENCLAW_STATE_DIR = saved(t);
  const loginSh = path.join(runtimeDir, 'openclaw', 'login.sh');
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_OPENCLAW_LOGIN: '1'
  }), true), { cmd: 'bash', args: [loginSh, 'tui', '--local'] });
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_OPENCLAW_LOGIN: '1',
    AGENTHUB_RESUME: '1',
    OPENCLAW_STATE_DIR, AGENTHUB_STATE_RESTORED: '1',
    AGENTHUB_CLAUDE_SESSION_ID: 'sess-1'
  }), true), {
    cmd: 'bash',
    args: [loginSh, 'tui', '--local', '--session', 'agent:main:main']
  });
  assert.equal(driver.isResumeCommand({
    cmd: 'bash', args: [loginSh, 'tui', '--local', '--session', 'agent:main:main']
  }), true);
  assert.equal(driver.isResumeCommand({
    cmd: 'bash', args: [loginSh, 'tui', '--local']
  }), false);

  const script = fs.readFileSync(loginSh, 'utf8');
  // Ordering is the point, not the exact body: the login prompt comes first, the export of what
  // it wrote second, and the model that matches the provider it just chose third — all inside
  // the "no auth file yet" branch, and all before the TUI is exec'd below.
  assert.match(script, new RegExp(
    'if \\[ ! -f "\\$\\{OPENCLAW_AUTH_FILE:-\\}" \\]; then' +
    '[\\s\\S]*?openclaw models auth add' +
    '[\\s\\S]*?sync-auth-profiles\\.js" export' +
    '[\\s\\S]*?apply_default_model' +
    '[\\s\\S]*?\\nfi'));
  assert.match(script, /sync-auth-profiles\.js" export/);
  assert.match(script, /^exec bash "\$SCRIPT_DIR\/start\.sh" "\$@"$/m);
  const entrypoint = fs.readFileSync(path.join(runtimeDir, 'openclaw', 'entrypoint.sh'), 'utf8');
  assert.match(entrypoint, /export AGENTHUB_OPENCLAW_LOGIN=1/);
  assert.doesNotMatch(entrypoint, /^\s*openclaw models auth add\s*$/m);
});

test('OpenClaw interactive resume uses the saved key with either hub ID', t => {
  const OPENCLAW_STATE_DIR = saved(t);
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_RESUME: '1',
    OPENCLAW_STATE_DIR, AGENTHUB_STATE_RESTORED: '1',
    AGENTHUB_CLAUDE_SESSION_ID: 'sess-1'
  }), true), {
    cmd: 'bash',
    args: [START, 'tui', '--local', '--session', 'agent:main:main'], startsCli: true
  });
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_RESUME: '1',
    OPENCLAW_STATE_DIR, AGENTHUB_STATE_RESTORED: '1',
    AGENTHUB_OPENCLAW_SESSION_ID: 'oc-9'
  }), true), {
    cmd: 'bash',
    args: [START, 'tui', '--local', '--session', 'agent:main:main'], startsCli: true
  });
});

test('OpenClaw autonomous and scheduled use local agent with message', () => {
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_MODE: 'autonomous', AGENTHUB_PROMPT: 'fix it'
  }), true), {
    cmd: 'bash',
    args: [START, 'agent', '--local', '--agent', 'main', '--message', 'fix it'], startsCli: true
  });
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_MODE: 'scheduled',
    AGENTHUB_PROMPT: 'report',
    AGENTHUB_OPENCLAW_AGENT_ID: 'ops'
  }), true), {
    cmd: 'bash',
    args: [START, 'agent', '--local', '--agent', 'ops', '--message', 'report'], startsCli: true
  });
});

test('OpenClaw autonomous resume keeps --session-id before --message', () => {
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_MODE: 'autonomous',
    AGENTHUB_PROMPT: 'continue',
    AGENTHUB_RESUME: '1',
    AGENTHUB_STATE_RESTORED: '1',
    AGENTHUB_CLAUDE_SESSION_ID: 'sess-9'
  }), true), {
    cmd: 'bash',
    args: [START,
      'agent', '--local', '--agent', 'main',
      '--session-id', 'sess-9', '--message', 'continue'
    ], startsCli: true
  });
});

test('OpenClaw resume recognition rejects fresh and merely resume-like commands', () => {
  const loginSh = path.join(runtimeDir, 'openclaw', 'login.sh');
  assert.equal(driver.isResumeCommand({
    cmd: 'bash', args: [START, 'tui', '--local', '--session', 'sess-1']
  }), true);
  assert.equal(driver.isResumeCommand({
    cmd: 'bash',
    args: [START, 'agent', '--local', '--agent', 'main', '--session-id', 'sess-1', '--message', 'p']
  }), true);
  assert.equal(driver.isResumeCommand({
    cmd: 'bash', args: [loginSh, 'tui', '--local', '--session', 'sess-1']
  }), true);
  assert.equal(driver.isResumeCommand({
    cmd: 'bash', args: [loginSh, 'tui', '--local']
  }), false);
  assert.equal(driver.isResumeCommand({
    cmd: 'bash', args: [START, 'tui', '--local']
  }), false);
  assert.equal(driver.isResumeCommand({
    cmd: 'bash', args: [START, 'agent', '--local', '--agent', 'main', '--session-id']
  }), false);
  assert.equal(driver.isResumeCommand({
    cmd: 'other', args: ['--session-id', 'x']
  }), false);
});

test('OpenClaw missing-resume fallback requires representative missing-session output', () => {
  assert.equal(driver.isMissingResume('No session found with id sess-1', 1), true);
  assert.equal(driver.isMissingResume('Session not found', 1), true);
  assert.equal(driver.isMissingResume('Unknown session id sess-1', 1), true);
  assert.equal(driver.isMissingResume('network failure', 1), false);
  assert.equal(driver.isMissingResume('No session found with id sess-1', 0), false);
});

test('OpenClaw prepare scrubs provider API keys and passes only present ones to the child', () => {
  const anthropic = environment({
    AGENTHUB_MODE: 'autonomous',
    ANTHROPIC_API_KEY: 'synthetic-anthropic',
    OPENAI_API_KEY: 'synthetic-openai',
    CURSOR_API_KEY: 'synthetic-cursor'
  });
  assert.deepEqual(driver.prepare(anthropic), {
    childEnv: {
      ANTHROPIC_API_KEY: 'synthetic-anthropic',
      OPENAI_API_KEY: 'synthetic-openai',
      CURSOR_API_KEY: 'synthetic-cursor'
    }
  });
  assert.equal(anthropic.ANTHROPIC_API_KEY, undefined);
  assert.equal(anthropic.OPENAI_API_KEY, undefined);
  assert.equal(anthropic.CURSOR_API_KEY, undefined);

  const onlyCursor = environment({ CURSOR_API_KEY: 'synthetic-cursor-only' });
  assert.deepEqual(driver.prepare(onlyCursor), {
    childEnv: { CURSOR_API_KEY: 'synthetic-cursor-only' }
  });
  assert.equal(onlyCursor.CURSOR_API_KEY, undefined);

  const none = environment();
  assert.equal(driver.prepare(none), undefined);
});

test('OpenClaw entrypoint owns state dir, auth mode, watcher, and stale-auth ordering', () => {
  const entrypoint = fs.readFileSync(path.join(runtimeDir, 'openclaw', 'entrypoint.sh'), 'utf8');
  assert.match(entrypoint, /export AGENTHUB_STATE_DIR=\.openclaw/);
  assert.match(entrypoint, /source "\$COMMON_ENTRYPOINT"/);
  assert.match(entrypoint, /OPENCLAW_STATE_DIR=|HOME\/\.openclaw/);
  assert.match(entrypoint, /OPENCLAW_AGENT_DIR=.*agents\/.*\/agent/);
  assert.match(entrypoint, /OPENCLAW_AUTH_FILE=.*auth-profiles\.json/);
  assert.match(entrypoint, /rm -f "\$OPENCLAW_AUTH_FILE"/);
  assert.match(entrypoint, /agents\/\*\/agent\/auth-profiles\.json/);
  assert.match(entrypoint, /agents\/\*\/agent\/openclaw-agent\.sqlite/);
  assert.match(entrypoint, /\/secrets\/openclaw\/auth-profiles\.json/);
  assert.match(entrypoint, /sync-auth-profiles\.js" import/);
  assert.match(entrypoint, /sync-auth-profiles\.js" export/);
  assert.match(entrypoint, /auth-watcher\.js/);
  assert.match(entrypoint, /AGENTHUB_OPENCLAW_AUTH_EXPECT_CREATE/);
  assert.match(entrypoint, /AGENTHUB_OPENCLAW_AUTH_BASELINE_SHA256/);
  assert.match(entrypoint, /AGENTHUB_OPENCLAW_LOGIN/);
  assert.match(entrypoint, /ANTHROPIC_API_KEY|OPENAI_API_KEY|CURSOR_API_KEY/);
  assert.match(entrypoint, /subscription\)/);
  assert.match(entrypoint, /apikey\)/);
  assert.match(entrypoint, /AGENTHUB_DRIVER="\$RUNTIME\/openclaw\/driver\.js"/);
  assert.ok(entrypoint.indexOf('source "$COMMON_ENTRYPOINT"') <
    entrypoint.indexOf('rm -f "$OPENCLAW_AUTH_FILE"'));
  assert.ok(entrypoint.indexOf('rm -f "$OPENCLAW_AUTH_FILE"') <
    entrypoint.indexOf('/secrets/openclaw/auth-profiles.json'));
  assert.ok(entrypoint.indexOf('sync-auth-profiles.js" import') <
    entrypoint.indexOf('sync-auth-profiles.js" export'));
  assert.ok(entrypoint.indexOf('sync-auth-profiles.js" export') <
    entrypoint.indexOf('AUTH_BASELINE_SHA256="$(node -e'));
});

test('OpenClaw image installs CLI and preserves custom-image injection paths', () => {
  const dockerfile = fs.readFileSync(path.join(runtimeDir, 'openclaw', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY common\s+\/opt\/session-agent\/common/);
  assert.match(dockerfile, /COPY openclaw\s+\/opt\/session-agent\/openclaw/);
  assert.match(dockerfile, /COPY openclaw\/entrypoint\.sh\s+\/usr\/local\/bin\/entrypoint\.sh/);
  assert.match(dockerfile, /ARG OPENCLAW_VERSION=2026\.7\.1-2/);
  assert.match(dockerfile, /npm install -g openclaw@\$\{OPENCLAW_VERSION\}/);
  assert.match(dockerfile, /test -x \/usr\/local\/bin\/node/);
  assert.match(dockerfile, /test -x \/usr\/local\/bin\/openclaw/);
  assert.doesNotMatch(dockerfile, /@anthropic-ai|@openai\/codex|COPY claude|COPY codex|COPY cursor/);
});

// OpenClaw reads credentials from SQLite, so a swapped file must be imported there too — the
// step the entrypoint and login.sh perform — or the restarted agent keeps the previous login.
test('OpenClaw installCredential writes the hub file and imports it into the agent SQLite store', () => {
  const os = require('node:os');
  const { readStoreFromSqlite } = require('../../openclaw/sync-auth-profiles');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-install-'));
  const stateDir = path.join(root, '.openclaw');
  const agentDir = path.join(stateDir, 'agents', 'main', 'agent');
  const env = {
    HOME: root, OPENCLAW_STATE_DIR: stateDir, OPENCLAW_AGENT_DIR: agentDir,
    OPENCLAW_AUTH_FILE: path.join(stateDir, 'auth-profiles.json'), AGENTHUB_OPENCLAW_AGENT_ID: 'main'
  };
  const body = Buffer.from(JSON.stringify({
    version: 1, profiles: { 'anthropic:work': { type: 'api_key', provider: 'anthropic', key: 'synthetic-key-swapped' } }
  }));

  assert.equal(driver.credentialPath(env), env.OPENCLAW_AUTH_FILE);
  assert.equal(driver.validCredential(body), true);
  assert.equal(driver.validCredential(Buffer.from('{"profiles":{}}')), false);
  driver.installCredential(env, body, env.OPENCLAW_AUTH_FILE);

  assert.equal(fs.readFileSync(env.OPENCLAW_AUTH_FILE, 'utf8'), body.toString());
  const store = readStoreFromSqlite(path.join(agentDir, 'openclaw-agent.sqlite'));
  assert.equal(store.profiles['anthropic:work'].key, 'synthetic-key-swapped');
});

// The image applies dependency-pins.json inside the shrinkwrapped OpenClaw package. A direct
// dependency has to be raised in place (an override that differs from it is EOVERRIDE), and
// verify has to catch a nested copy that npm left at the old version.
test('OpenClaw dependency pins raise direct and transitive packages and catch a missed copy', () => {
  const os = require('node:os');
  const { apply, verify } = require('../../openclaw/pin-dependencies');
  const pins = { openclaw: '1.0.0', pins: { tar: '7.5.21', 'proxy-addr': '2.0.8' } };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-pins-'));
  const write = (rel, json) => {
    fs.mkdirSync(path.join(root, rel), { recursive: true });
    fs.writeFileSync(path.join(root, rel, 'package.json'), JSON.stringify(json));
  };
  write('.', { name: 'openclaw', version: '1.0.0', dependencies: { tar: '7.5.19', express: '5.2.1' } });

  apply(root, pins);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies.tar, '7.5.21');
  assert.equal(pkg.dependencies.express, '5.2.1');
  assert.deepEqual(pkg.overrides, { tar: '$tar', 'proxy-addr': '2.0.8' });

  write('node_modules/tar', { name: 'tar', version: '7.5.21' });
  write('node_modules/proxy-addr', { name: 'proxy-addr', version: '2.0.8' });
  assert.deepEqual(verify(root, pins), []);

  write('node_modules/express/node_modules/proxy-addr', { name: 'proxy-addr', version: '2.0.7' });
  assert.match(verify(root, pins).join('\n'), /proxy-addr: 2\.0\.7 at .*express/);

  assert.throws(() => apply(root, { ...pins, openclaw: '2.0.0' }), /checked against openclaw 2\.0\.0/);
});

test('the reader pin must be reviewed before overriding a newer copy, including a nested one', t => {
  const { apply } = require('../../openclaw/pin-dependencies');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'reader-pin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pins = { openclaw: '1.0.0', pins: { domutils: '4.1.0' } };
  const manifest = (dir, version) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
  };
  manifest(root, pins.openclaw);
  const direct = path.join(root, 'node_modules/domutils');
  const nested = path.join(root, 'node_modules/linkedom/node_modules/domutils');
  manifest(direct, '4.2.0');
  manifest(nested, '3.2.2');
  assert.throws(() => apply(root, pins), /domutils/);
  manifest(direct, '3.2.2');
  manifest(nested, '4.1.0');
  assert.throws(() => apply(root, pins), /domutils/);
  manifest(nested, '3.2.2');
  apply(root, pins);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).overrides.domutils, '4.1.0');
  manifest(direct, '4.1.0');
  manifest(nested, '4.1.0');
  apply(root, pins);
  manifest(nested, '4.2.0');
  assert.throws(() => apply(root, pins), /domutils/);
});
