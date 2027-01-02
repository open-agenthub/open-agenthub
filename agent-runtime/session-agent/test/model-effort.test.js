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
