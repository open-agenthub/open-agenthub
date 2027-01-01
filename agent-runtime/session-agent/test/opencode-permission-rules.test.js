'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const rules = async permission => {
  const { restorePermissionRules } = await import('../../opencode/permission-rules.mjs');
  const config = { permission };
  restorePermissionRules(config);
  // The order decides in OpenCode, so it is compared as well.
  return JSON.stringify(config.permission);
};

test('without own rules everything goes to the plugin', async () => {
  assert.equal(await rules(undefined), '{"*":"allow"}');
  assert.equal(await rules('allow'), '{"*":"allow"}');
  assert.equal(await rules('ask'), '{"*":"allow"}');
});

test('an own deny holds, in the place its author gave it', async () => {
  assert.equal(await rules('deny'), '{"*":"deny"}');
  assert.equal(await rules({ bash: 'deny' }), '{"*":"allow","bash":"deny"}');
  assert.equal(await rules({ bash: { '*': 'ask', 'rm *': 'deny' } }), '{"*":"allow","bash":{"*":"allow","rm *":"deny"}}');
  assert.equal(await rules({ '*': 'deny', bash: 'ask' }), '{"*":"deny","bash":"allow"}');
  assert.equal(await rules({ bash: 'deny', '*': 'allow' }), '{"bash":"deny","*":"allow"}');
});

test('a rule in an unknown form is not guessed', async () => {
  for (const permission of [['deny'], 7, { bash: 'never' }, { bash: null }, { bash: { 'rm *': { now: 'deny' } } }, 'never']) {
    await assert.rejects(rules(permission), /unknown permission rule/);
  }
});
