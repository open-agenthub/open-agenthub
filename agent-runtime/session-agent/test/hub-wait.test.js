'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { endedByItself, hubError, isPassingStatus, waitForHub } = require('../../common/hub-wait');

function clock() {
  let time = 0;
  const slept = [];
  return { slept, now: () => time, sleep: async ms => { slept.push(ms); time += ms; }, fetchImpl: async () => ({}), pass: ms => { time += ms; } };
}
const away = () => { throw hubError('away', true); };

test('a hub that stays away is given up after five minutes, with growing pauses', async () => {
  const c = clock();
  await assert.rejects(waitForHub(away, { env: {}, ...c }), /away/);
  assert.deepEqual(c.slept.slice(0, 6), [1000, 2000, 4000, 8000, 10000, 10000]);
  assert.ok(c.now() > 285_000 && c.now() < 300_000, String(c.now()));
});

test('the limit can be shortened, not extended, and a later end of the caller counts as well', async () => {
  for (const [value, most] of [['0', 0], ['20', 20_000], ['999', 300_000], ['soon', 300_000]]) {
    const c = clock();
    await assert.rejects(waitForHub(away, { env: { AGENTHUB_PERMISSION_RETRY_SECONDS: value }, ...c }));
    assert.ok(c.now() <= most && (most === 0 || c.now() > most / 3), value + ': ' + c.now());
  }
  const c = clock();
  await assert.rejects(waitForHub(away, { env: {}, ...c, until: 5000 }));
  assert.ok(c.now() < 5000);
});

test('an answer and a refusal end the wait, and a log that cannot be reached does not matter', async () => {
  const c = clock();
  let calls = 0;
  c.fetchImpl = async () => { throw new Error('no agent'); };
  assert.equal(await waitForHub(async () => ++calls < 3 ? away() : 'answer', { env: {}, ...c }), 'answer');
  await assert.rejects(waitForHub(() => { calls += 1; throw hubError('refused', false); }, { env: {}, ...c }), /refused/);
  assert.equal(calls, 4);
  assert.deepEqual([200, 302, 400, 401, 403, 404, 408, 429, 500, 503].filter(isPassingStatus), [408, 429, 500, 503]);
});

test('the report that a wait ended by itself is tried three times, and any answer will do (#1095)', async () => {
  for (const [replies, calls] of [[[{ ok: true }], 1], [[{ ok: false, status: 404 }], 1], [[null, { ok: true }], 2], [[null, null, null, null], 3]]) {
    const bodies = [];
    await endedByItself('req-1', {}, async (url, init) => {
      bodies.push(JSON.parse(init.body));
      const reply = replies[bodies.length - 1];
      if (!reply) throw new Error('lost');
      return reply;
    }, async () => {});
    assert.deepEqual(bodies, Array(calls).fill({ event: 'approval-request', id: 'req-1', done: true }));
  }
});
