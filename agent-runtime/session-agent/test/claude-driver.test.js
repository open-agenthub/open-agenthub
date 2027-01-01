'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const runtimeDir = path.join(__dirname, '..', '..');
const claude = require('../../claude/driver');
// Every command starts with the settings file of claude-provider-address.test.js; its path is new each time.
const driver = { ...claude, buildCommand: (...given) => {
  const command = claude.buildCommand(...given), at = command.args.indexOf('--settings');
  return { ...command, args: command.args.toSpliced(at, 2) };
} };

// A HOME without a saved session id. Without HOME the driver falls back to /home/agent, which in a
// session pod is the pod's own home: its ~/.claude/agenthub-session-id then replaced the fixture's
// id and four resume tests failed there while passing in CI.
const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-driver-home-'));
process.on('exit', () => fs.rmSync(emptyHome, { recursive: true, force: true }));

function environment(overrides = {}) {
  return {
    AGENTHUB_MODE: 'interactive',
    AGENTHUB_PROMPT: '',
    AGENTHUB_ALLOWED_TOOLS: '',
    AGENTHUB_HAS_MCP: '0',
    AGENTHUB_RESUME: '0',
    AGENTHUB_CLAUDE_SESSION_ID: '',
    AGENTHUB_STATE_RESTORED: '0',
    HOME: emptyHome,
    ...overrides
  };
}

test('Claude driver exposes its state and subscription-auth contract', () => {
  assert.equal(driver.name, 'Claude');
  assert.equal(driver.stateDir, '.claude');
  assert.equal(driver.authFilename, '.credentials.json');
  // Only what the CLI fetches again by itself; installed plugins and skills stay in the archive.
  assert.deepEqual(driver.stateExcludes, ['.claude/plugins/marketplaces', '.claude/backups']);
  assert.deepEqual(driver.attachmentCapabilities, {
    nativeImages: false,
    localImagePaths: true,
    mcpImages: true
  });
  assert.equal(typeof driver.prepare, 'function');
});

test('Claude prepare scopes the API key to the provider child and leaves subscription mode unchanged', () => {
  const apiKeyEnv = environment({ ANTHROPIC_API_KEY: 'synthetic-claude-key' });

  assert.deepEqual(driver.prepare(apiKeyEnv), {
    childEnv: { ANTHROPIC_API_KEY: 'synthetic-claude-key' }
  });
  assert.equal(apiKeyEnv.ANTHROPIC_API_KEY, undefined);

  const subscriptionEnv = environment();
  assert.equal(driver.prepare(subscriptionEnv), undefined);
  assert.equal(subscriptionEnv.ANTHROPIC_API_KEY, undefined);
});

test('Claude interactive fresh command retains fixed session id', () => {
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session'
  }), true), {
    cmd: 'claude', args: ['--session-id', 'fixed-session']
  });
});

test('Claude interactive session starts on its prompt and stays a live REPL', () => {
  // The positional prompt is what makes an API-created session already be working when a person
  // takes it over; -p would answer once and exit, leaving nothing to take over.
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_PROMPT: 'triage the failing build',
    AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session'
  }), true), {
    cmd: 'claude', args: ['--session-id', 'fixed-session', '--', 'triage the failing build']
  });

  const bare = driver.buildCommand(environment({ AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session' }), true);
  assert.deepEqual(bare.args, ['--session-id', 'fixed-session']);
  assert.ok(!bare.args.includes('-p'));
});

test('Claude appends a caller system prompt in every mode without replacing its own', () => {
  const interactive = driver.buildCommand(environment({
    AGENTHUB_SYSTEM_PROMPT: 'You review, you do not commit.',
    AGENTHUB_PROMPT: 'look at the diff'
  }), true);
  assert.deepEqual(interactive.args,
    ['--append-system-prompt', 'You review, you do not commit.', '--', 'look at the diff']);
  // --system-prompt would drop Claude Code's own instructions along with its tool guidance.
  assert.ok(!interactive.args.includes('--system-prompt'));

  const chat = driver.buildCommand(environment({
    AGENTHUB_UI_MODE: 'chat', AGENTHUB_SYSTEM_PROMPT: 'be terse'
  }), true);
  assert.deepEqual(chat.args.slice(0, 2), ['--append-system-prompt', 'be terse']);

  const autonomous = driver.buildCommand(environment({
    AGENTHUB_MODE: 'autonomous', AGENTHUB_SYSTEM_PROMPT: 'be terse', AGENTHUB_PROMPT: 'fix it'
  }), true);
  assert.deepEqual(autonomous.args,
    ['--append-system-prompt', 'be terse', '-p', '--permission-mode', 'acceptEdits', '--', 'fix it']);
});

test('Claude appends the built-in tool list before the owner prompt (#585)', () => {
  const runtime = require('node:path').join(__dirname, '..', '..');
  const withTools = driver.buildCommand(environment({
    RUNTIME: runtime, AGENTHUB_BROWSER_ENABLED: '1', AGENTHUB_SPAWN_MCP_ENABLED: '1',
    AGENTHUB_SYSTEM_PROMPT: 'be terse'
  }), true);
  const appended = withTools.args[withTools.args.indexOf('--append-system-prompt') + 1];
  assert.match(appended, /^# AgentHub session\n/);
  assert.match(appended, /secret_request/);
  assert.ok(appended.endsWith('\n\nbe terse'));

  const blocked = driver.buildCommand(environment({
    RUNTIME: runtime, AGENTHUB_BROWSER_ENABLED: '1',
    AGENTHUB_BLOCKED_MCP_SERVERS: '["agenthub_browser"]'
  }), true);
  assert.ok(!blocked.args.includes('--append-system-prompt'));
});

test('Claude does not re-submit the prompt when resuming an interactive session', () => {
  // The restored conversation already contains the task; repeating it would start the work over.
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_PROMPT: 'triage the failing build',
    AGENTHUB_RESUME: '1',
    AGENTHUB_STATE_RESTORED: '1',
    AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session'
  }), true), {
    cmd: 'claude', args: ['--resume', 'fixed-session']
  });

  // A resume that was requested but has no restored state is a fresh start, so the prompt applies.
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_PROMPT: 'triage the failing build',
    AGENTHUB_RESUME: '1',
    AGENTHUB_STATE_RESTORED: '0',
    AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session'
  }), true).args, ['--session-id', 'fixed-session', '--', 'triage the failing build']);
});

test('Claude continues a converted autonomous run as the same conversation, without the prompt', () => {
  // docs/session-mode-conversion.md: the hub fixes the session id, so the autonomous -p run and
  // the interactive resume after conversion share one conversation. The task must not be
  // submitted again — it is the first turn of that conversation already.
  const autonomous = driver.buildCommand(environment({
    AGENTHUB_MODE: 'autonomous', AGENTHUB_PROMPT: 'triage the failing build',
    AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session'
  }), true);
  assert.deepEqual(autonomous.args,
    ['--session-id', 'fixed-session', '-p', '--permission-mode', 'acceptEdits', '--', 'triage the failing build']);

  const terminal = driver.buildCommand(environment({
    AGENTHUB_MODE: 'interactive', AGENTHUB_PROMPT: 'triage the failing build',
    AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1', AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session'
  }), true);
  assert.deepEqual(terminal, { cmd: 'claude', args: ['--resume', 'fixed-session'] });

  const chat = driver.buildCommand(environment({
    AGENTHUB_MODE: 'interactive', AGENTHUB_UI_MODE: 'chat', AGENTHUB_PROMPT: 'triage the failing build',
    AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1', AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session'
  }), true);
  assert.deepEqual(chat.args.slice(0, 2), ['--resume', 'fixed-session']);
  assert.ok(!chat.args.includes('triage the failing build'));
  assert.equal(chat.pipe, true);
});

test('Claude resume command requires requested resume, restored state, and fixed id', () => {
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_RESUME: '1',
    AGENTHUB_STATE_RESTORED: '1',
    AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session'
  }), true), {
    cmd: 'claude', args: ['--resume', 'fixed-session']
  });

  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_RESUME: '1',
    AGENTHUB_STATE_RESTORED: '1',
    AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session'
  }), false), {
    cmd: 'claude', args: ['--session-id', 'fixed-session']
  });
});

test('Claude names its transcript from the fixed session id and the cwd slug', () => {
  const home = '/home/agent';
  const expected = path.join(home, '.claude', 'projects', '-workspace-repo', 'fixed-session.jsonl');
  const seen = [];
  const fakeFs = { existsSync(file) { seen.push(file); return file === expected; } };

  assert.equal(driver.findTranscript({
    env: environment({ AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session' }),
    home, cwd: '/workspace/repo', fs: fakeFs
  }), expected);
  assert.deepEqual(seen, [expected]);

  // Not written yet (first turn pending): asked again later rather than guessed.
  assert.equal(driver.findTranscript({
    env: environment({ AGENTHUB_CLAUDE_SESSION_ID: 'other' }), home, cwd: '/workspace/repo', fs: fakeFs
  }), null);
  // Without a fixed id there is nothing to look for.
  assert.equal(driver.findTranscript({ env: environment(), home, cwd: '/workspace/repo', fs: fakeFs }), null);
});

test('Claude resume falls back only on the CLI saying the conversation is gone', () => {
  assert.equal(driver.isMissingResume('No conversation found with session ID: abc', 1, 15_000), true);
  assert.equal(driver.isMissingResume('No conversation found to continue', 1, 500), true);
  assert.equal(driver.isMissingResume('No conversation found for session', 0, 1), false);
});

test('Claude keeps --resume through a fast crash that is not about the conversation', () => {
  // An expired login or an unreachable API dies within a second or two; that used to count as
  // "no saved conversation" and the next launch dropped --resume along with the history.
  assert.equal(driver.isMissingResume('Invalid API key · Please run /login', 1, 1_200), false);
  assert.equal(driver.isMissingResume('fetch failed: ECONNREFUSED', 1, 300), false);
  assert.equal(driver.isMissingResume('', 1, 0), false);
});

test('Claude chat command streams JSON on both ends through a pipe', () => {
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_UI_MODE: 'chat',
    AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session'
  }), true), {
    cmd: 'claude',
    args: ['--session-id', 'fixed-session', '-p', '--input-format', 'stream-json',
      '--output-format', 'stream-json', '--include-partial-messages', '--verbose'],
    pipe: true
  });
});

test('Claude chat command keeps resume and MCP config handling', () => {
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_UI_MODE: 'chat',
    AGENTHUB_RESUME: '1',
    AGENTHUB_STATE_RESTORED: '1',
    AGENTHUB_HAS_MCP: '1',
    AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session'
  }), true), {
    cmd: 'claude',
    args: ['--mcp-config', '/secrets/mcp/mcp.json', '--resume', 'fixed-session',
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--include-partial-messages', '--verbose'],
    pipe: true
  });
});

test('Claude chat ui mode only applies to interactive sessions', () => {
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_UI_MODE: 'chat',
    AGENTHUB_MODE: 'autonomous',
    AGENTHUB_PROMPT: 'fix it'
  }), true), {
    cmd: 'claude',
    args: ['-p', '--permission-mode', 'acceptEdits', '--', 'fix it']
  });
});

test('Claude autonomous command retains prompt permission mode and allowlist', () => {
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_MODE: 'autonomous',
    AGENTHUB_PROMPT: 'fix it',
    AGENTHUB_ALLOWED_TOOLS: '["Read","Edit"]'
  }), true), {
    cmd: 'claude',
    args: ['-p', '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit', '--', 'fix it']
  });
});

test('Claude automation translates MCP rules and exact shell commands into native allowed tools', () => {
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_MODE: 'autonomous',
    AGENTHUB_PROMPT: 'fix it',
    AGENTHUB_ALLOWED_TOOLS: '["Read","Edit","Read"]',
    AGENTHUB_ALLOWED_MCP_TOOLS: '["mcp__docs__search","mcp__git__*"]',
    AGENTHUB_ALLOWED_COMMANDS: '["git status","npm test"]'
  }), true), {
    cmd: 'claude',
    args: ['-p', '--permission-mode', 'acceptEdits', '--allowedTools',
      'Read,Edit,mcp__docs__search,mcp__git__*,Bash(git status),Bash(npm test)', '--', 'fix it']
  });
});

test('Claude built-in policy rejects comma injection and unsafe native delimiters', () => {
  for (const rule of [
    'Read,Bash(*)',
    'Read\nBash(*)',
    'Bash(git status))',
    'Bash(git status;rm -rf /)'
  ]) {
    assert.throws(() => driver.buildCommand(environment({
      AGENTHUB_MODE: 'autonomous',
      AGENTHUB_ALLOWED_TOOLS: JSON.stringify([rule])
    }), true), /invalid Claude built-in policy entry/i);
  }
});

test('Claude built-in policy accepts only a non-broadening single-entry legacy value', () => {
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_MODE: 'autonomous',
    AGENTHUB_ALLOWED_TOOLS: 'Read'
  }), true).args.slice(-4, -2), ['--allowedTools', 'Read']);
  assert.throws(() => driver.buildCommand(environment({
    AGENTHUB_MODE: 'autonomous',
    AGENTHUB_ALLOWED_TOOLS: 'Read,Bash(*)'
  }), true), /invalid Claude built-in policy/i);
});

test('Claude shell policy fails closed for glob, compound, substitution, and redirection syntax', () => {
  for (const command of [
    'git *',
    'git status && rm -rf /',
    'echo $(whoami)',
    'echo safe,Write',
    'cat file > output'
  ]) {
    assert.throws(() => driver.buildCommand(environment({
      AGENTHUB_MODE: 'scheduled',
      AGENTHUB_ALLOWED_COMMANDS: JSON.stringify([command])
    }), true), /unsafe Claude shell policy entry/i);
  }
});

test('Claude MCP policy fails closed for partial or ambiguous native patterns', () => {
  for (const pattern of ['docs__search', 'mcp__docs__sea?ch', 'mcp__*__search']) {
    assert.throws(() => driver.buildCommand(environment({
      AGENTHUB_MODE: 'autonomous',
      AGENTHUB_ALLOWED_MCP_TOOLS: JSON.stringify([pattern])
    }), true), /invalid Claude MCP policy entry/i);
  }
});

test('Claude scheduled command and MCP config retain current ordering', () => {
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_MODE: 'scheduled',
    AGENTHUB_PROMPT: 'report',
    AGENTHUB_HAS_MCP: '1',
    AGENTHUB_CLAUDE_SESSION_ID: 'fixed-session'
  }), true), {
    cmd: 'claude',
    args: ['--mcp-config', '/secrets/mcp/mcp.json', '--session-id', 'fixed-session',
      '-p', '--permission-mode', 'acceptEdits', '--', 'report']
  });
});

test('Claude entrypoint keeps auth restore and watcher provider-specific', () => {
  const entrypoint = fs.readFileSync(path.join(runtimeDir, 'claude', 'entrypoint.sh'), 'utf8');

  assert.match(entrypoint, /source "\$COMMON_ENTRYPOINT"/);
  assert.match(entrypoint, /\/secrets\/claude\/credentials\.json/);
  assert.match(entrypoint, /\$HOME\/\.claude\/\.credentials\.json/);
  // The upload itself moved into the watcher; the entrypoint only launches it, and has to
  // hand over the baseline so the credential it just restored is not echoed straight back.
  assert.match(entrypoint, /node "\$RUNTIME\/claude\/auth-watcher\.js"/);
  assert.match(entrypoint, /AGENTHUB_CLAUDE_AUTH_BASELINE_SHA256="\$AUTH_BASELINE_SHA256"/);
  assert.match(entrypoint, /AGENTHUB_CLAUDE_AUTH_EXPECT_CREATE="\$AUTH_EXPECT_CREATE"/);
  // Without pre-accepted trust the interactive TUI stops on its safety dialog and an
  // API-created session never starts the task it was given.
  assert.match(entrypoint, /claude\/workspace-trust\.mjs" "\$HOME\/\.claude\.json" "\$CLAUDE_WORKDIR"/);
  assert.match(entrypoint, /claude\/hooks\/mcp-policy-hook\.sh/);
  assert.match(entrypoint, /AGENTHUB_DRIVER="\$RUNTIME\/claude\/driver\.js"/);
  assert.match(entrypoint, /exec node "\$RUNTIME\/common\/server\.js"/);
  assert.ok(entrypoint.indexOf('source "$COMMON_ENTRYPOINT"') <
    entrypoint.indexOf('/secrets/claude/credentials.json'));
});

test('Claude image preserves runtime and custom-image injection paths', () => {
  const dockerfile = fs.readFileSync(path.join(runtimeDir, 'claude', 'Dockerfile'), 'utf8');

  assert.match(dockerfile, /COPY common\s+\/opt\/session-agent\/common/);
  assert.match(dockerfile, /COPY claude\s+\/opt\/session-agent\/claude/);
  assert.match(dockerfile, /COPY claude\/entrypoint\.sh\s+\/usr\/local\/bin\/entrypoint\.sh/);
  // Asserts the pinning mechanism, not the number — update-agent-runtimes.yml rewrites
  // the ARG, and a literal version here would fail on every bump.
  assert.match(dockerfile, /ARG CLAUDE_CODE_VERSION=\d+\.\d+\.\d+/);
  assert.match(dockerfile, /npm install -g @anthropic-ai\/claude-code@\$\{CLAUDE_CODE_VERSION\}/);
  assert.match(dockerfile, /claude --version 2>&1 \| grep -Fq "\$CLAUDE_CODE_VERSION"/);
  assert.match(dockerfile, /\/usr\/local\/bin\/claude/);
});

test('Claude follows the launched process after clear before its new transcript exists', () => {
  const home = fs.mkdtempSync('/tmp/agenthub-claude-switch-');
  const cwd = '/workspace/repo';
  const first = '11111111-1111-1111-1111-111111111111';
  const second = '22222222-2222-2222-2222-222222222222';
  const env = environment({ HOME: home, AGENTHUB_CLAUDE_SESSION_ID: first });
  fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'sessions', '42.json'), JSON.stringify({ pid: 42, cwd, sessionId: second }));
  const file = driver.findTranscript({ env, home, cwd, fs, pid: 42 });
  assert.ok(file.endsWith('/' + second + '.jsonl'));
  env.AGENTHUB_RESUME = '1';
  env.AGENTHUB_STATE_RESTORED = '1';
  assert.deepEqual(driver.buildCommand(env, true).args, ['--resume', second]);
  fs.rmSync(home, { recursive: true, force: true });
});

test('restored Claude discovery uses the cleared ID before its process has launched', () => {
  const home = fs.mkdtempSync('/tmp/agenthub-claude-restore-');
  const id = '22222222-2222-2222-2222-222222222222';
  const root = path.join(home, '.claude');
  const file = path.join(root, 'projects', '-workspace-repo', id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n');
  fs.writeFileSync(path.join(root, 'agenthub-session-id'), id + '\n');
  assert.equal(driver.findTranscript({ env: environment({ AGENTHUB_RESUME: '1', AGENTHUB_CLAUDE_SESSION_ID: 'original' }), home, cwd: '/workspace/repo', fs }), file);
  fs.rmSync(home, { recursive: true, force: true });
});

test('Claude without a credential signs in inside the agent PTY before the interactive CLI', () => {
  const signIn = path.join(runtimeDir, 'claude', 'sign-in.sh');
  assert.deepEqual(driver.buildCommand(environment({
    AGENTHUB_CLAUDE_SIGN_IN: '1', AGENTHUB_PROMPT: 'triage the failing build',
    AGENTHUB_CLAUDE_SESSION_ID: '11111111-1111-4111-8111-111111111111'
  }), true), { cmd: 'bash', args: [signIn, '--session-id', '11111111-1111-4111-8111-111111111111', '--', 'triage the failing build'] });
  // Chat mode and unattended runs have no terminal to sign in through.
  assert.equal(driver.buildCommand(environment({ AGENTHUB_CLAUDE_SIGN_IN: '1', AGENTHUB_UI_MODE: 'chat' }), true).cmd, 'claude');
  assert.equal(driver.buildCommand(environment({ AGENTHUB_CLAUDE_SIGN_IN: '1', AGENTHUB_MODE: 'autonomous' }), true).cmd, 'claude');
  assert.equal(driver.buildCommand(environment(), true).cmd, 'claude');
});

// Runs the entrypoint's own credential section, with the mounted secret's path pointed at a
// fixture, so the decision under test is the shell that ships rather than a copy of it.
function entrypointDecision({ mounted = false, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-entrypoint-'));
  try {
    const entrypoint = fs.readFileSync(path.join(runtimeDir, 'claude', 'entrypoint.sh'), 'utf8');
    const start = entrypoint.indexOf('AUTH_EXPECT_CREATE=1');
    const end = entrypoint.indexOf('CLAUDE_WORKDIR=');
    const secret = path.join(dir, 'credentials.json');
    if (mounted) fs.writeFileSync(secret, '{"claudeAiOauth":{}}');
    const section = entrypoint.slice(start, end)
      .replaceAll('/secrets/claude/credentials.json', secret)
      .replace('node "$RUNTIME/common/model-endpoint.js" probe messages', ':');
    const result = require('node:child_process').spawnSync('bash', ['-c',
      'set -euo pipefail\n' + section + '\necho "sign-in=${AGENTHUB_CLAUDE_SIGN_IN:-0}"'], {
      env: { PATH: process.env.PATH, HOME: dir, RUNTIME: runtimeDir, ...env }, encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split('\n').at(-1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Claude entrypoint starts the sign-in only when the pod has no credential at all', () => {
  assert.equal(entrypointDecision(), 'sign-in=1');
  assert.equal(entrypointDecision({ env: { AGENTHUB_MODE: 'interactive', AGENTHUB_AUTH_MODE: 'auto' } }), 'sign-in=1');
  assert.equal(entrypointDecision({ mounted: true }), 'sign-in=0');
  assert.equal(entrypointDecision({ env: { ANTHROPIC_API_KEY: 'sk-ant-example' } }), 'sign-in=0');
  assert.equal(entrypointDecision({ env: { AGENTHUB_AUTH_MODE: 'customendpoint' } }), 'sign-in=0');
  assert.equal(entrypointDecision({ env: { AGENTHUB_MODE: 'autonomous' } }), 'sign-in=0');
  assert.equal(entrypointDecision({ env: { AGENTHUB_MODE: 'scheduled' } }), 'sign-in=0');
  // An optional secret key the owner never stored arrives as an empty variable or none at all.
  assert.equal(entrypointDecision({ env: { ANTHROPIC_API_KEY: '' } }), 'sign-in=1');
});

// sign-in.sh against a stand-in `claude` that records how it was called and answers
// `auth status` the way 2.1.287 does.
function runSignIn({ loggedIn = false, credentials = false, env = {}, loginExit = 0, interrupt = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sign-in-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(dir, '.claude'));
    if (credentials) fs.writeFileSync(path.join(dir, '.claude', '.credentials.json'), '{"claudeAiOauth":{}}');
    const log = path.join(dir, 'calls');
    fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env bash
echo "$*" >> "${log}"
if [ "$1 $2" = "auth status" ]; then
  printf '{\\n  "loggedIn": ${loggedIn},\\n  "authMethod": "none"\\n}\\n'; exit ${loggedIn ? 0 : 1}
fi
if [ "$1 $2" = "auth login" ]; then
  ${interrupt ? 'kill -INT $PPID; sleep 0.2; exit 130' : `exit ${loginExit}`}
fi
exit 0
`, { mode: 0o755 });
    const result = require('node:child_process').spawnSync('bash', [path.join(runtimeDir, 'claude', 'sign-in.sh'), '--session-id', 'example', 'the task'], {
      env: { PATH: bin + ':' + process.env.PATH, HOME: dir, ...env }, encoding: 'utf8'
    });
    return { status: result.status, calls: fs.readFileSync(log, 'utf8').trim().split('\n') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Claude sign-in.sh logs in only when nothing is there, then always starts the TUI', () => {
  const tui = '--session-id example the task';
  assert.deepEqual(runSignIn().calls, ['auth status --json', 'auth login', tui]);
  // A restart after the login wrote its file, or any credential the CLI itself reports.
  assert.deepEqual(runSignIn({ credentials: true }).calls, [tui]);
  assert.deepEqual(runSignIn({ loggedIn: true }).calls, ['auth status --json', tui]);
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    assert.deepEqual(runSignIn({ env: { [name]: 'example' } }).calls, [tui]);
  }
  // A failed or cancelled login leaves the person at the TUI's own /login.
  assert.deepEqual(runSignIn({ loginExit: 1 }).calls, ['auth status --json', 'auth login', tui]);
  const interrupted = runSignIn({ interrupt: true });
  assert.deepEqual(interrupted.calls, ['auth status --json', 'auth login', tui]);
  assert.equal(interrupted.status, 0);
});

test('Claude follows a resumed conversation in the project directory that holds it (#669)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-claude-elsewhere-'));
  const id = '33333333-3333-3333-3333-333333333333';
  const projects = path.join(home, '.claude', 'projects');
  // The autonomous run started in /workspace; the converted pod starts in /workspace/repo.
  const original = path.join(projects, '-workspace', id + '.jsonl');
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, '{}\n');
  fs.mkdirSync(path.join(projects, '-workspace-repo'), { recursive: true });
  const env = environment({ HOME: home, AGENTHUB_CLAUDE_SESSION_ID: id });
  assert.equal(driver.findTranscript({ env, home, cwd: '/workspace/repo', fs }), original);
  assert.equal(driver.findTranscript({ env, home, cwd: '/workspace/repo', fs, pid: 4242 }), original);

  // Once the current directory has the file, that one is the conversation.
  const local = path.join(projects, '-workspace-repo', id + '.jsonl');
  fs.writeFileSync(local, '{}\n');
  assert.equal(driver.findTranscript({ env, home, cwd: '/workspace/repo', fs }), local);
  fs.rmSync(home, { recursive: true, force: true });
});

test('Claude still names the current directory for a conversation not written anywhere yet', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-claude-unwritten-'));
  const id = '44444444-4444-4444-4444-444444444444';
  const env = environment({ HOME: home, AGENTHUB_CLAUDE_SESSION_ID: id });
  // After /clear the running CLI names its next id before writing it: followed in its own directory.
  assert.equal(driver.findTranscript({ env, home, cwd: '/workspace/repo', fs, pid: 4242 }),
    path.join(home, '.claude', 'projects', '-workspace-repo', id + '.jsonl'));
  assert.equal(driver.findTranscript({ env, home, cwd: '/workspace/repo', fs }), null);
  fs.rmSync(home, { recursive: true, force: true });
});

test('Claude counts Escape and the composer Stop key Ctrl+C as a turn interrupt, nothing else (#686)', () => {
  assert.equal(driver.isTurnInterrupt('\x1b'), true);
  assert.equal(driver.isTurnInterrupt('\x03'), true);
  for (const data of ['\r', 'c', '\x1b[A', '\x03\x03', '']) assert.equal(driver.isTurnInterrupt(data), false, JSON.stringify(data));
});
