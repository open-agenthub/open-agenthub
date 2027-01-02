'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { startLine } = require('../../common/start-line');
const { createHarness } = require('./common-server-harness');

const ROOT = path.join(__dirname, '..', '..');
// Every folder with a driver, not a list: a sixth runtime is covered the day it is added.
const AGENTS = fs.readdirSync(ROOT).filter(name => fs.existsSync(path.join(ROOT, name, 'driver.js')));
const SESSION = '11111111-1111-4111-8111-111111111111';
const LOGIN = { AGENTHUB_CLAUDE_SIGN_IN: '1', AGENTHUB_CODEX_DEVICE_AUTH: '1', AGENTHUB_CURSOR_LOGIN: '1',
  AGENTHUB_OPENCLAW_LOGIN: '1', AGENTHUB_OPENCODE_LOGIN: '1', AGENTHUB_OPENCODE_REFRESH_CONFIG: '1' };
const TASKS = ['unique-task', '--unique-task', '--unique-task=x', 'fix the\nunique-task "now"', '/unique-task'];

function environments(task) {
  const base = { HOME: '/nonexistent', AGENTHUB_PROMPT: task, AGENTHUB_CLAUDE_SESSION_ID: SESSION, AGENTHUB_MODEL_NAME: 'sample-model',
    AGENTHUB_SYSTEM_PROMPT: 'unique-persona', AGENTHUB_HAS_MCP: '1', AGENTHUB_ALLOWED_TOOLS: '["Read","Bash(unique-rule:*)"]',
    AGENTHUB_AUTO_APPROVE: '1' };
  const resumed = { AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1' };
  return ['interactive', 'autonomous', 'scheduled'].flatMap(mode => ['terminal', 'chat'].flatMap(ui =>
    [{}, LOGIN, resumed, { ...LOGIN, ...resumed }].map(more => ({ ...base, ...more, AGENTHUB_MODE: mode, AGENTHUB_UI_MODE: ui }))));
}

for (const agent of AGENTS) {
  const driver = require(path.join(ROOT, agent, 'driver.js'));

  test(`${agent}: the start line has every option and no text`, () => {
    for (const task of TASKS) {
      for (const env of environments(task)) {
        const command = driver.buildCommand({ ...env }, true, { trial: true });
        const line = startLine(command);
        assert.doesNotMatch(line, /unique/, line);
        const texts = ['--', '--allowedTools', '--append-system-prompt', '--message'];
        const expected = command.args.map((arg, index) => texts.includes(command.args[index - 1]) ? `<${arg.length} characters>`
          : arg.startsWith('--prompt=') ? `--prompt=<${arg.length - '--prompt='.length} characters>` : arg);
        // A new option of a driver belongs in start-line.js: as a word, with a value to show, or with a text.
        assert.equal(line, [command.cmd, ...expected].join(' '));
      }
    }
  });
}

// What a driver reads from the saved state does not come from the hub: a person can have chosen it.
function savedHome(t, files) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'start-line-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(home, name)), { recursive: true });
    fs.writeFileSync(path.join(home, name), text);
  }
  return home;
}
function resumedLine(agent, home, more = {}) {
  const env = { HOME: home, AGENTHUB_MODE: 'interactive', AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1', ...more };
  return startLine(require(path.join(ROOT, agent, 'driver.js')).buildCommand(env, true, { trial: true }));
}
const chats = key => ({ '.openclaw/agents/main/sessions/sessions.json': JSON.stringify({ [key]: { sessionId: 'native', updatedAt: 1 } }),
  '.openclaw/agents/main/sessions/native.jsonl': '{}\n' });

test('the name a person gave a chat is a text too', t => {
  const start = `bash ${path.join(__dirname, '../../openclaw/start.sh')}`;
  for (const name of ['über uns:mai', 'unique-name', '11111111-1111-4111-8111-111111111111', 'main2']) {
    const key = `agent:main:${name}`;
    assert.equal(resumedLine('openclaw', savedHome(t, chats(key))), `${start} tui --local --session <${key.length} characters>`);
  }
  assert.equal(resumedLine('openclaw', savedHome(t, chats('agent:main:main'))), `${start} tui --local --session agent:main:main`);
  // The name of the agent comes from a variable of the session.
  assert.equal(startLine({ cmd: 'openclaw', args: ['agent', '--local', '--agent', 'unique-agent'] }), 'openclaw agent --local --agent <12 characters>');
});

test('the saved ids of the other agents stay readable', t => {
  const id = 'ses_0123456789abcdefABCDEFGHIJ';
  assert.match(resumedLine('claude', savedHome(t, { '.claude/agenthub-session-id': SESSION })), new RegExp(` --resume ${SESSION}$`));
  const codex = savedHome(t, { '.codex/agenthub-thread-id': SESSION });
  for (const [mode, end] of [['interactive', ''], ['autonomous', ' -- <7 characters>']]) {
    assert.match(resumedLine('codex', codex, { AGENTHUB_MODE: mode, AGENTHUB_PROMPT: 'go on!!', CODEX_HOME: path.join(codex, '.codex') }),
      new RegExp(` resume ${SESSION}${end}$`));
  }
  assert.match(resumedLine('cursor', savedHome(t, {}), { AGENTHUB_CURSOR_SESSION_ID: SESSION }), new RegExp(` --resume ${SESSION}$`));
  assert.match(resumedLine('opencode', savedHome(t, { '.opencode/agenthub-session-id': id })), new RegExp(` --session ${id}$`));
});

test('an argument that nobody has listed shows its length only', () => {
  assert.equal(startLine({ cmd: 'sample', args: ['--new', 'text', '--new=text', 'one word'] }),
    'sample <5 characters> <4 characters> <10 characters> <8 characters>');
  // Text that looks like an option of ours stays a text.
  assert.equal(startLine({ cmd: 'sample', args: ['--message', '--model', 'more'] }), 'sample --message <7 characters> <4 characters>');
  assert.equal(startLine({ cmd: 'sample', args: ['--', '--model', 'more'] }), 'sample -- <7 characters> <4 characters>');
  assert.equal(startLine({ cmd: 'codex', args: ['resume', 'unique-task'] }), 'codex resume <11 characters>');
  // A value that does not look like the option's own ones.
  for (const option of ['--model', '--resume', '--session', '--session-id', '--settings', '--mcp-config', '--permission-mode', '--sandbox']) {
    assert.equal(startLine({ cmd: 'sample', args: [option, 'unique text'] }), `sample ${option} <11 characters>`);
  }
  assert.equal(startLine({ cmd: 'bash', args: ['/home/agent/unique.sh'] }), 'bash <21 characters>');
});

test('the session agent writes this line', t => {
  const lines = [];
  t.mock.method(console, 'log', (...args) => lines.push(args.join(' ')));
  createHarness({ AGENTHUB_PROMPT: 'unique task' }, { buildCommand: env => ({ cmd: 'sample', args: ['-p', '--', env.AGENTHUB_PROMPT] }) });
  const start = lines.filter(line => line.includes(' cmd='));
  assert.equal(start.length, 1);
  assert.match(start[0], / cmd=sample -p -- <11 characters>$/);
  assert.doesNotMatch(lines.join('\n'), /unique/);
});
