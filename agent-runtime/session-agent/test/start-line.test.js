'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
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

test('an argument that nobody has listed shows its length only', () => {
  assert.equal(startLine({ cmd: 'sample', args: ['--new', 'text', '--new=text', 'one word'] }),
    'sample <5 characters> <4 characters> <10 characters> <8 characters>');
  // Text that looks like an option of ours stays a text.
  assert.equal(startLine({ cmd: 'sample', args: ['--message', '--model', 'more'] }), 'sample --message <7 characters> <4 characters>');
  assert.equal(startLine({ cmd: 'sample', args: ['--', '--model', 'more'] }), 'sample -- <7 characters> <4 characters>');
  assert.equal(startLine({ cmd: 'codex', args: ['resume', 'unique-task'] }), 'codex resume <11 characters>');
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
