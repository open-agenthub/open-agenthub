'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createHarness, requestHttp } = require('./common-server-harness');
const { createWorkReport, REPORT_MS, MAX_WITHOUT_PROGRESS_MS, MAX_END_REPEAT_MS } = require('../../common/work-report');

const settle = () => new Promise(resolve => setImmediate(resolve));

function rig({ fail = () => false } = {}) {
  const r = { clock: 1_000_000, state: 'idle', mark: '', sent: [], tries: 0 };
  r.report = createWorkReport({
    now: () => r.clock,
    sample: () => ({ state: r.state, mark: r.mark }),
    send: async state => { r.tries++; if (fail(r.tries)) throw new Error('hub away'); r.sent.push([r.clock, state]); return r.answer ?? 'taken'; }
  });
  /** The pod's timer: every 5 s. */
  r.pass = async ms => { for (const end = r.clock + ms; r.clock < end;) { r.clock += 5_000; r.report.check(); await settle(); } };
  return r;
}

test('an idle agent sends nothing, a working one every 30 s, and the end once', async () => {
  const r = rig();
  await r.pass(10 * 60_000);
  assert.deepEqual(r.sent, []);
  r.state = 'working';
  r.report.check(); await settle();
  assert.equal(r.sent.length, 1);
  await r.pass(5 * 60_000);
  assert.equal(r.sent.length, 11);
  r.state = 'waiting';
  await r.pass(10 * 60_000);
  assert.deepEqual(r.sent.slice(11).map(s => s[1]), ['waiting']);
  r.state = 'working'; await r.pass(5_000);
  r.state = 'idle'; await r.pass(60_000);
  assert.deepEqual(r.sent.slice(12).map(s => s[1]), ['working', 'idle']);
});

test('a lost report is followed by the next one', async () => {
  const r = rig({ fail: n => n === 2 || n === 3 });
  r.state = 'working';
  r.report.check(); await settle();
  await r.pass(3 * 60_000);
  const gaps = r.sent.slice(1).map((s, i) => s[0] - r.sent[i][0]);
  assert.equal(Math.max(...gaps), 3 * REPORT_MS);
});

test('a turn that ends while a report is on its way is still reported', async () => {
  let release;
  const sent = [];
  let state = 'working';
  const report = createWorkReport({ now: () => 1, sample: () => ({ state, mark: '' }),
    send: s => { sent.push(s); return sent.length === 1 ? new Promise(resolve => { release = resolve; }) : Promise.resolve('taken'); } });
  report.check(); state = 'idle'; report.check();
  assert.deepEqual(sent, ['working']);
  release(); await settle();
  assert.deepEqual(sent, ['working', 'idle']);
});

test('the end of a turn during an outage is repeated until the hub takes it', async () => {
  let away = false;
  const r = rig({ fail: () => away });
  r.state = 'working'; r.report.check(); await settle();
  away = true;
  await r.pass(350_000);
  r.state = 'waiting';
  await r.pass(40_000);
  away = false;
  await r.pass(REPORT_MS);
  assert.deepEqual(r.sent.map(s => s[1]), ['working', 'waiting']);
  await r.pass(10 * 60_000);
  assert.equal(r.sent.length, 2);
});

test('after a night without a hub the question still arrives before the sweep deletes again', async () => {
  let away = false;
  const r = rig({ fail: () => away });
  r.state = 'working'; r.report.check(); await settle();
  away = true;
  r.state = 'waiting'; await r.pass(12 * 60 * 60_000 + 5_000);
  away = false;
  const back = r.clock;
  await r.pass(5 * 60_000);
  const hub = fs.readFileSync(path.join(__dirname, '../../../backend/Persistence/SessionActivity.cs'), 'utf8');
  const grace = Number(/ReportGrace = (\d+) \* ReportInterval/.exec(hub)[1]) * REPORT_MS;
  assert.equal(r.sent.at(-1)[1], 'waiting');
  assert.ok(r.sent.at(-1)[0] - back < grace / 2);
});

test('work that goes on after an outage and ends before the next report is reported at once', async () => {
  let away = false;
  const r = rig({ fail: () => away });
  r.state = 'working'; r.report.check(); await settle();
  away = true;
  await r.pass(350_000);
  r.state = 'waiting'; await r.pass(5_000);
  away = false;
  r.state = 'working'; await r.pass(5_000);
  r.state = 'waiting'; await r.pass(5_000);
  assert.deepEqual(r.sent.slice(1).map(s => s[1]), ['working', 'waiting']);
  assert.equal(r.sent.at(-1)[0], r.clock);
  await r.pass(5 * 60_000);
  assert.equal(r.sent.length, 3);
});

test('the end is not repeated to a hub that refuses it, nor for ever', async () => {
  const refused = rig();
  refused.state = 'working'; refused.report.check(); await settle();
  refused.answer = 'refused';
  refused.state = 'idle'; await refused.pass(10 * 60_000);
  assert.deepEqual(refused.sent.map(s => s[1]), ['working', 'idle']);

  const lost = rig({ fail: n => n > 1 });
  lost.state = 'working'; lost.report.check(); await settle();
  lost.state = 'idle'; await lost.pass(MAX_END_REPEAT_MS + 60_000);
  const tries = lost.tries;
  assert.ok(tries >= MAX_END_REPEAT_MS / REPORT_MS);
  await lost.pass(10 * 60_000);
  assert.equal(lost.tries, tries);
});

test('24 h without progress stop the reports, and progress brings them back', async () => {
  const r = rig();
  r.state = 'working';
  await r.pass(MAX_WITHOUT_PROGRESS_MS - 60_000);
  r.mark = 'a tool ended';
  await r.pass(MAX_WITHOUT_PROGRESS_MS - 60_000);
  assert.ok(r.clock - r.sent.at(-1)[0] <= REPORT_MS);
  await r.pass(3 * 60_000);
  const last = r.sent.length;
  await r.pass(60 * 60_000);
  assert.equal(r.sent.length, last);
  r.mark = 'another'; await r.pass(5_000);
  assert.equal(r.sent.length, last + 1);
});

test('the hub knows the same interval', () => {
  const hub = path.join(__dirname, '../../../backend/Persistence/SessionActivity.cs');
  const seconds = /ReportInterval = TimeSpan\.FromSeconds\((\d+)\)/.exec(fs.readFileSync(hub, 'utf8'));
  assert.equal(Number(seconds[1]) * 1000, REPORT_MS);
});

const env = { AGENTHUB_CALLBACK_TOKEN: 'work-token', AGENTHUB_CALLBACK_URL: 'http://hub.test/internal/sessions/s1' };
const headers = { 'X-Agent-Token': 'work-token', 'Content-Type': 'application/json' };
function server(extraEnv, driver) {
  const states = [];
  const s = { clock: 10_000_000, states, status: 204 };
  s.h = createHarness({ ...env, ...extraEnv }, driver, { now: () => s.clock, fetchResponse: (url, options) => {
    if (!url.endsWith('/agent-state')) return undefined;
    assert.equal(options.headers['X-Agent-Token'], 'work-token');
    s.launch = options.headers['X-Agent-Launch'];
    states.push(JSON.parse(options.body).state);
    return { ok: s.status < 300, status: s.status };
  } });
  s.turn = event => requestHttp(s.h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event }), '127.0.0.1');
  s.pass = async ms => { for (const end = s.clock + ms; s.clock < end;) { s.clock += 5_000;
    for (const i of s.h.intervals.filter(i => i.ms === REPORT_MS / 6)) i.callback(); await settle(); } };
  return s;
}

test('with turn hooks the turn decides, not the output, and nobody has to watch', async () => {
  const s = server({}, { turnHooks: true });
  s.h.terminals[0].emitData('prompt drawn');
  await s.pass(60_000);
  assert.deepEqual(s.states, []);
  await s.turn('prompt'); await settle();
  await s.pass(10 * 60_000); // a tool call without a word
  assert.equal(s.states.filter(x => x === 'working').length, 21);
  await s.turn('question'); await s.pass(60_000);
  await s.turn('answered'); await s.pass(5_000);
  await s.turn('stop'); await s.pass(60_000);
  assert.deepEqual(s.states.slice(21), ['waiting', 'working', 'idle']);
});

test('a hub that is restarting gets the question again, one that refuses it does not', async () => {
  for (const [status, times] of [[503, 3], [401, 1], [404, 1]]) {
    const s = server({}, { turnHooks: true });
    await s.turn('prompt'); await settle();
    s.status = status;
    await s.turn('question'); await settle();
    await s.pass(2 * REPORT_MS);
    assert.deepEqual(s.states.slice(1), Array(times).fill('waiting'), String(status));
    s.status = 204;
    await s.pass(5 * 60_000);
    assert.equal(s.states.length, 1 + times + (status === 503 ? 1 : 0), String(status));
  }
});

test('a spinner is no progress where the turn is known', async () => {
  const s = server({}, { turnHooks: true });
  await s.turn('prompt'); await settle();
  for (let hours = 0; hours < 25; hours++) { s.h.terminals[0].emitData('*'); await s.pass(60 * 60_000); }
  const count = s.states.length;
  s.h.terminals[0].emitData('*'); await s.pass(60 * 60_000);
  assert.equal(s.states.length, count);
});

test('without turn hooks output of the last 30 s counts', async () => {
  const s = server({}, {});
  s.h.terminals[0].emitData('text'); await s.pass(25_000);
  assert.deepEqual(s.states, ['working']);
  await s.pass(60_000);
  assert.deepEqual(s.states, ['working', 'idle']);
  await s.pass(10 * 60_000);
  assert.equal(s.states.length, 2);
});

test('an unattended run works until it exits', async () => {
  const s = server({ AGENTHUB_MODE: 'autonomous' }, { turnHooks: true });
  await s.pass(5 * 60_000);
  assert.ok(s.states.length >= 10 && s.states.every(x => x === 'working'));
});

test('work reports identify the launch even when the callback token survives a resume', async () => {
  const s = server({ AGENTHUB_MODEL_LAUNCH: 'launch-b' }, { turnHooks: true });
  await s.turn('prompt');
  await s.pass(5000);
  assert.equal(s.launch, 'launch-b');
});
