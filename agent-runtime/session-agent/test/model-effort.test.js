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

const { createHarness } = require('./common-server-harness');
const { effortFrame } = require('../../common/model-effort');

for (const agent of ['Claude', 'Codex']) {
  for (const available of [true, false]) {
    test(agent + ' resume checks current account before passing effort: ' + available, async () => {
      const driver = require('../../' + agent.toLowerCase() + '/driver');
      const harness = createHarness({
        AGENTHUB_MODEL_EFFORT: 'high', AGENTHUB_MODEL_NAME: 'current',
        AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1',
        AGENTHUB_CLAUDE_SESSION_ID: 'e7dc1b58-5175-4db4-b0aa-8d16cb778df9'
      }, { name: agent, buildCommand: driver.buildCommand }, {
        modelCatalog: { get: async () => ({ models: [{ id: 'current',
          capabilities: { reasoningEfforts: available ? ['high'] : ['low'] } }] }) }
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(harness.spawns.length, 1);
      const args = harness.spawns[0].args;
      assert.ok(args.includes(agent === 'Claude' ? '--resume' : 'resume'));
      assert.equal(driver.isResumeCommand({ cmd: harness.spawns[0].cmd, args }), true);
      assert.equal(args.includes(agent === 'Claude' ? 'high' : 'model_reasoning_effort="high"'), available);
    });
  }
}

test('only the current footer supplies a level after a terminal change', () => {
  assert.deepEqual(effortFrame('Claude', ['● high · /effort']), { effort: 'high' });
  assert.deepEqual(effortFrame('Codex', ['GPT-6 Sol medium fast · /workspace']), { effort: 'medium' });
  assert.deepEqual(effortFrame('Codex', ['• Model changed to gpt-6-sol medium for this session only']), { effort: null });
  assert.deepEqual(effortFrame('Cursor', ['● high · /effort']), {});
});
