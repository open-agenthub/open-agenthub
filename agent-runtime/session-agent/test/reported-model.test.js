'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createModelReporter, modelFrom } = require('../../common/reported-model');

function reporter(send, files = fs) {
  return createModelReporter({ agent: 'Claude', files, home: '', env: {}, send,
    mask: value => value === 'masked' ? '[removed]' : value });
}

test('reads only main answers written after launch and after a confirmed switch', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'model-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'main.jsonl');
  const sent = [];
  const reports = reporter(async value => { sent.push(value); return true; });
  const answer = (model, time, isSidechain = false) => JSON.stringify({
    type: 'assistant', message: { role: 'assistant', model }, isSidechain, timestamp: new Date(time)
  }) + '\n';
  reports.reset(100);
  await fs.writeFile(file, answer('old', 90));
  await reports.check(file);
  await fs.appendFile(file, answer('one', 110) + answer('child', 120, true));
  await reports.check(file);
  reports.reset(130, 'picked');
  await reports.check(file);
  await fs.appendFile(file, answer('fallback', 140));
  await reports.check(file);
  await reports.check(file);
  assert.deepEqual(sent, [null, 'one', 'picked', 'fallback']);
});

test('retry only the latest valid report after a failed callback', async () => {
  const sent = [];
  const reports = reporter(async value => { sent.push(value); if (value) throw Error(); return true; });
  reports.reset(100);
  await reports.check();
  for (const id of ['bad id', 'a'.repeat(201), 'masked', '<synthetic>']) reports.record(id, 110);
  reports.record('demo/a', 111);
  await reports.check();
  await reports.check();
  assert.deepEqual(sent, [null, 'demo/a', 'demo/a']);
});

test('only native response fields count', () => {
  assert.equal(modelFrom('Codex', { type: 'turn_context', payload: { model: 'requested' } }), undefined);
  assert.equal(modelFrom('Codex', { type: 'token_usage_record', payload: { model: 'used' } }), 'used');
  const row = { type: 'message', message: { role: 'assistant', provider: 'one', model: 'two' } };
  assert.equal(modelFrom('OpenClaw', row), 'one/two');
  assert.equal(modelFrom('Cursor', row), undefined);
});
