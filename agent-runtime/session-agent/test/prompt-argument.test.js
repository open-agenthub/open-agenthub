'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { assertTaskIsText, notASubcommand } = require('../../common/prompt-argument');

const ROOT = path.join(__dirname, '..', '..');
// Every folder with a driver, not a list: a sixth runtime is covered the day it is added.
const AGENTS = fs.readdirSync(ROOT).filter(name => fs.existsSync(path.join(ROOT, name, 'driver.js')));
const SESSION = '11111111-1111-4111-8111-111111111111';
const LOGIN = { AGENTHUB_CLAUDE_SIGN_IN: '1', AGENTHUB_CODEX_DEVICE_AUTH: '1', AGENTHUB_CURSOR_LOGIN: '1',
  AGENTHUB_OPENCLAW_LOGIN: '1', AGENTHUB_OPENCODE_LOGIN: '1' };
const TASKS = ['hello', '--version', '--model=x', '-c', '-', 'mcp', 'resume', '--resume', '--continue',
  'two words', '  --version', '--a\n--b', '/review'];

function environments(task) {
  const base = { HOME: '/nonexistent', AGENTHUB_PROMPT: task, AGENTHUB_CLAUDE_SESSION_ID: SESSION, AGENTHUB_MODEL_NAME: 'sample',
    AGENTHUB_SYSTEM_PROMPT: 'be brief', AGENTHUB_HAS_MCP: '1', AGENTHUB_ALLOWED_TOOLS: '["Read","Edit"]', AGENTHUB_AUTO_APPROVE: '1' };
  const resumed = { AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1' };
  return ['interactive', 'autonomous', 'scheduled'].flatMap(mode => [{}, LOGIN, resumed, { ...LOGIN, ...resumed }]
    .map(more => ({ ...base, ...more, AGENTHUB_MODE: mode })));
}

for (const agent of AGENTS) {
  const driver = require(path.join(ROOT, agent, 'driver.js'));

  test(`${agent}: the first message is the last argument and stands behind the separator`, () => {
    for (const task of TASKS) {
      for (const env of environments(task)) {
        const resumes = env.AGENTHUB_RESUME === '1';
        const { args, taskOnStdin } = driver.buildCommand({ ...env }, true);
        // Only OpenCode's unattended runs; opencode-driver.test.js looks at what reaches the program.
        assert.equal(taskOnStdin === true, agent === 'opencode' && env.AGENTHUB_MODE !== 'interactive');
        if (taskOnStdin) {
          assertTaskIsText(driver, env, true);
          continue;
        }
        // An interactive resume already holds the task.
        if (resumes && env.AGENTHUB_MODE === 'interactive') {
          assert.ok(!args.includes('--') && !args.some(arg => arg.startsWith('--prompt=')), args.join(' '));
          continue;
        }
        const last = args.at(-1);
        if (last.startsWith('--prompt=')) assert.equal(last, `--prompt=${task}`);
        else {
          assert.ok(['--', '--message'].includes(args.at(-2)), args.join(' '));
          assert.ok(last === task || last === `${task} `, JSON.stringify(last));
        }
        assertTaskIsText(driver, env, true);
      }
    }
  });

  test(`${agent}: a first message never makes a fresh session look resumed`, t => {
    // An empty OpenClaw home is a pause before the first chat, even on a restored pod.
    const state = {};
    if (agent === 'openclaw') {
      const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'prompt-chat-'));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const dir = path.join(root, 'agents/main/sessions');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({
        'agent:main:main': { sessionId: 'native', updatedAt: 1 }
      }));
      fs.writeFileSync(path.join(dir, 'native.jsonl'), '{}\n');
      state.OPENCLAW_STATE_DIR = root;
    }
    for (const task of TASKS) {
      for (const env of environments(task)) {
        assert.equal(driver.isResumeCommand(driver.buildCommand({ ...env, ...state }, true)), env.AGENTHUB_RESUME === '1',
          `${env.AGENTHUB_MODE} ${JSON.stringify(task)}`);
      }
    }
  });
}

test('a driver that does not separate the first message is refused', () => {
  const driver = build => ({ name: 'sample', buildCommand: env => ({ cmd: 'sample', args: build(env.AGENTHUB_PROMPT) }) });
  for (const build of [task => [task], task => ['--prompt', task], task => ['--', task, '--verbose'], task => ['-p', task, '--'],
    task => [`--text=${task}`]]) {
    assert.throws(() => assertTaskIsText(driver(build), {}, false), /does not separate/);
  }
  for (const build of [task => ['--', task], task => [`--prompt=${task}`], task => ['--message', task], () => ['-p']]) {
    assertTaskIsText(driver(build), {}, false);
  }
});

test('a task on standard input is not an argument too, and an unattended run without its task is refused', () => {
  const command = (args, more) => ({ name: 'sample', buildCommand: env => ({ cmd: 'sample', args: args(env.AGENTHUB_PROMPT), ...more }) });
  for (const args of [task => ['--', task], task => [`--prompt=${task}`], task => [task]]) {
    assert.throws(() => assertTaskIsText(command(args, { taskOnStdin: true }), {}, false), /as an argument and on standard input/);
  }
  for (const mode of ['autonomous', 'scheduled']) {
    assertTaskIsText(command(() => ['run'], { taskOnStdin: true }), { AGENTHUB_MODE: mode }, false);
    assert.throws(() => assertTaskIsText(command(() => ['run']), { AGENTHUB_MODE: mode, AGENTHUB_PROMPT: 'go' }, false), /does not pass the task on/);
  }
  // An interactive resume holds the task already.
  assertTaskIsText(command(() => ['--continue']), { AGENTHUB_MODE: 'interactive' }, true);
});

test('the word the check uses is new every time, so no option of the person can contain it', () => {
  const seen = [];
  const driver = { name: 'sample', buildCommand: env => {
    seen.push(env.AGENTHUB_PROMPT);
    return { cmd: 'sample', args: ['--system', `about ${seen[0]}`, '--', env.AGENTHUB_PROMPT] };
  } };
  assert.throws(() => assertTaskIsText(driver, {}, false), /does not separate/);
  assertTaskIsText(driver, {}, false);
  assert.notEqual(seen[0], seen[1]);
});

test('only a single word gets a space, and a slash command none', () => {
  assert.equal(notASubcommand('mcp'), 'mcp ');
  for (const text of ['', 'fix it', '/review', ' mcp', 'mcp\n']) assert.equal(notASubcommand(text), text);
});
