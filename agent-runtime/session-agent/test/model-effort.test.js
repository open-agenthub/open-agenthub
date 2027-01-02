'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { switchEffort } = require('../../common/model-effort');

function fixture() {
  let clock = 0;
  const keys = [];
  const confirmation = '⎿ Set model to Opus 5.6 for this session only with high effort';
  const tools = {
    catalog: () => ({ models: [{ id: 'opus', label: 'Opus', capabilities: { reasoningEfforts: ['high'] } }] }),
    before: () => [confirmation],
    type: command => keys.push(command),
    keys: key => keys.push(key),
    screen: () => ['Select model', '❯ 2. Opus ✔', '◐ High effort ←/→ to adjust', 's to use this session only'],
    lines: () => [confirmation, confirmation]
  };
  const change = (level = 'high') => switchEffort('Claude', 'opus', level, tools, {
    now: () => clock, wait: ms => { clock += ms; }
  });
  return { tools, keys, change };
}

test('effort changes apply only to this session', async () => {
  const { keys, change } = fixture();
  assert.equal((await change()).effort, 'high');
  assert.deepEqual(keys, ['/model', 's']);
});

test('unknown effort and unrecognised picker never submit a choice', async () => {
  const { tools, keys, change } = fixture();
  await assert.rejects(change('max'), { code: 'invalid_effort' });
  assert.deepEqual(keys, []);
  tools.screen = () => ['Select model', '❯ 2. Opus ✔', '◐ High effort ←/→ to adjust'];
  await assert.rejects(change(), { code: 'model_switch_not_confirmed' });
  assert.deepEqual(keys, ['/model']);
});

test('an earlier confirmation does not count', async () => {
  const { tools, change } = fixture();
  tools.lines = tools.before;
  await assert.rejects(change(), { code: 'model_switch_not_confirmed' });
});

const { createHarness, requestHttp, until } = require('./common-server-harness');
const { effortFrame } = require('../../common/model-effort');

for (const agent of ['Claude', 'Codex']) {
  for (const available of [true, false]) {
    test(agent + ' resumes synchronously with the hub choice: ' + available, async () => {
      const driver = require('../../' + agent.toLowerCase() + '/driver');
      const harness = createHarness({
        ...(available ? { AGENTHUB_MODEL_EFFORT: 'high' } : { AGENTHUB_EFFORT_DROPPED: '1' }), AGENTHUB_MODEL_NAME: 'current',
        AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1',
        AGENTHUB_CLAUDE_SESSION_ID: 'e7dc1b58-5175-4db4-b0aa-8d16cb778df9'
      }, { name: agent, buildCommand: driver.buildCommand }, {
        modelCatalog: { get: assert.fail }
      });
      assert.equal(harness.spawns.length, 1);
      const args = harness.spawns[0].args;
      assert.ok(args.includes(agent === 'Claude' ? '--resume' : 'resume'));
      assert.equal(driver.isResumeCommand({ cmd: harness.spawns[0].cmd, args }), true);
      assert.equal(args.includes(agent === 'Claude' ? 'high' : 'model_reasoning_effort="high"'), available);
      harness.signals.SIGTERM();
      await until(() => harness.terminals[0].killed, "shutdown after the final save");
    });
  }
}

test('only the current footer supplies a level after a terminal change', () => {
  assert.deepEqual(effortFrame('Claude', ['● high · /effort']), { effort: 'high' });
  assert.deepEqual(effortFrame('Codex', ['GPT-6 Sol medium fast · /workspace']), { effort: 'medium' });
  assert.deepEqual(effortFrame('Codex', ['• Model changed to gpt-6-sol medium for this session only']), { effort: null });
  assert.deepEqual(effortFrame('Cursor', ['● high · /effort']), {});
});

test('two successive account switches always have a running process to stop', async () => {
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token', AGENTHUB_MODEL_EFFORT: 'high' },
    {}, { modelCatalog: { get: assert.fail } });
  for (const index of [0, 1]) {
    const response = await requestHttp(harness, 'PUT', '/agenthub/credentials',
      { 'X-Agent-Token': 'correct-token', 'X-Agent-Provider': 'test', 'Content-Length': '7' }, '{"a":1}');
    assert.equal(response.status, 202);
    assert.ok(harness.terminals[index].killed);
    harness.terminals[index].emitExit({ exitCode: 0 });
    assert.equal(harness.spawns.length, index + 2);
    assert.equal(harness.spawns.at(-1).options.env.AGENTHUB_MODEL_EFFORT, undefined);
  }
});

test('short screen refuses before input and an ignored session key closes the picker', async () => {
  const { tools, keys, change } = fixture();
  tools.size = { cols: 44, rows: 14 };
  await assert.rejects(change(), { code: 'effort_screen_small' });
  assert.deepEqual(keys, []);
  tools.size.rows = 24;
  tools.lines = tools.before;
  const screen = tools.screen;
  tools.screen = () => [...screen(), 'esc to cancel'];
  await assert.rejects(change(), { code: 'model_switch_not_confirmed' });
  assert.deepEqual(keys, ['/model', 's', '\x1b']);
});

test('xterm continuations and CLI line breaks both confirm the choice', async () => {
  const { tools, change } = fixture();
  const { renderLines } = require('../../common/model-switch');
  const { Terminal } = require('@xterm/headless');
  const text = tools.before()[0];
  const rows = await renderLines(text, { cols: 44, rows: 24 }, Terminal, true);
  assert.equal(rows[0], text);
  tools.lines = () => [...rows, '⎿ Set model to Opus 5.6 for this session', 'only with high effort'];
  assert.equal((await change()).effort, 'high');
});

test('the idle activity timer publishes a terminal-only change without a new turn', async () => {
  const { FakeSocket } = require('./common-server-harness');
  const harness = createHarness({}, { name: 'Claude', modelSwitch: {} });
  const socket = new FakeSocket();
  harness.runtime.webSocketServer.connect(socket, '/');
  socket.emit('message', JSON.stringify({ type: 'subscribe', channel: 'activity', details: true }));
  const timer = harness.intervals.find(item => item.ms === 500);
  for (const level of ['medium', 'high']) {
    harness.terminals[0].emitData('\r\x1b[2K● ' + level + ' · /effort');
    await new Promise(resolve => setTimeout(resolve, 30));
    timer.callback();
    assert.ok(socket.sent.some(frame => frame.includes('"effort":"' + level + '"')));
  }
});

for (const agent of ['Claude', 'Codex']) {
  for (const result of ['available', 'removed', 'offline']) {
    test(agent + ' checks the saved effort for this run: ' + result, async () => {
      const driver = require('../../' + agent.toLowerCase() + '/driver');
      const harness = createHarness({
        AGENTHUB_MODE: 'autonomous', AGENTHUB_RUN_UID: 'run', AGENTHUB_MODEL_NAME: 'current',
        AGENTHUB_MODEL_EFFORT: 'high', AGENTHUB_PROMPT: 'Hello'
      }, { name: agent, buildCommand: driver.buildCommand }, {
        modelCatalog: { async get() {
          if (result === 'offline') throw new Error('offline');
          const reasoningEfforts = result === 'available' ? ['high'] : ['medium'];
          return { state: 'ok', models: [{ id: 'current', capabilities: { reasoningEfforts } }] };
        } }
      });
      await until(() => harness.spawns.length === 1, 'scheduled start');
      assert.equal(harness.spawns[0].args.includes(agent === 'Claude' ? 'high' : 'model_reasoning_effort="high"'),
        result === 'available');
      harness.signals.SIGTERM();
    });
  }
}

test('SIGTERM ends a routine before a pending catalog returns', async () => {
  let complete;
  const catalog = new Promise(resolve => { complete = resolve; });
  let reading = false;
  const harness = createHarness({
    AGENTHUB_MODE: 'scheduled', AGENTHUB_RUN_UID: 'run', AGENTHUB_MODEL_NAME: 'current',
    AGENTHUB_MODEL_EFFORT: 'high', AGENTHUB_PROMPT: 'Hello'
  }, { name: 'Claude' }, {
    modelCatalog: { get() { reading = true; return catalog; } }
  });
  assert.equal(reading, true);
  harness.signals.SIGTERM();
  await until(() => harness.exits.length === 1, 'exit without waiting for the probe');
  assert.deepEqual(harness.exits, [0]);
  complete({ state: 'ok', models: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.spawns.length, 0);
});
