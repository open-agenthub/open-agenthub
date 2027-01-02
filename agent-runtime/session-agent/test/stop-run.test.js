'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { stopRun } = require('../../common/stop-run');

test('an exited CLI cannot acknowledge a stop', async () => {
  const cli = spawn('true');
  await once(cli, 'exit');
  assert.equal(stopRun({ pid: cli.pid, write: assert.fail }), null);
});

test('finish stops a separate group without touching a sibling', { timeout: 8000 }, async t => {
  const sibling = spawn('sleep', ['30']);
  const cli = spawn('sh', ['-c', 'setsid sleep 30 & echo $!; wait']);
  t.after(() => { sibling.kill(); cli.kill(); });
  const [line] = await once(cli.stdout, 'data');
  const child = Number(line.toString().trim());
  const exit = once(cli, 'exit');
  const finish = stopRun({ pid: cli.pid, write(key) {
    assert.equal(key, '\x03');
    cli.kill();
  } });
  await exit;
  await finish();
  const stat = require('node:fs').readFileSync;
  try {
    assert.match(stat('/proc/' + child + '/stat', 'utf8'), /\) Z /);
  } catch (error) {
    assert.equal(error.code, 'ENOENT');
  }
  assert.equal(sibling.exitCode, null);
  assert.equal(sibling.signalCode, null);
});

test('a denied signal is logged once and does not block the next child', async t => {
  const cli = spawn('sh', ['-c', 'sleep 30 & a=$!; sleep 30 & echo "$a $!"; wait']);
  const [line] = await once(cli.stdout, 'data');
  const [denied, other] = line.toString().trim().split(' ').map(Number);
  const kill = process.kill.bind(process);
  t.after(() => {
    for (const pid of [denied, other, cli.pid]) {
      try { kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  });
  const warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(message));
  let attempts = 0, stopped = false;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === denied) {
      attempts++;
      throw Object.assign(new Error(), { code: 'EPERM' });
    }
    if (pid === other) stopped = true;
    return kill(pid, signal);
  });
  const exit = once(cli, 'exit');
  const finish = stopRun({ pid: cli.pid, write() { cli.kill(); } });
  await exit;
  await finish();
  assert.equal(attempts, 1);
  assert.equal(stopped, true);
  assert.deepEqual(warnings, [
    '[agent] Cannot signal process ' + denied + '. Skipping it.',
    '[agent] Processes still running after stop: 1'
  ]);
});

test('a rejected cleanup still saves state and confirms the stop', async t => {
  const { createHarness, requestHttp, until } = require('./common-server-harness');
  t.mock.method(require('../../common/stop-run'), 'stopRun', () => async () => { throw new Error(); });
  const h = createHarness({
    AGENTHUB_CALLBACK_TOKEN: 'token', AGENTHUB_MODEL_LAUNCH: 'launch', AGENTHUB_MODE: 'autonomous',
    AGENTHUB_STATE_PUT_URL: 'https://example.com/state', AGENTHUB_CALLBACK_URL: 'https://example.com/hub'
  });
  const stopId = 'a'.repeat(32);
  assert.equal((await requestHttp(h, 'POST', '/agenthub/stop-run', {
    'X-Agent-Token': 'token', 'X-Agent-Launch': 'launch', 'X-Stop-Id': stopId
  })).status, 200);
  h.terminals[0].emitExit({ exitCode: 130 });
  await until(() => h.exits.length, 'final report');
  assert.deepEqual(h.exits, [0]);
  assert.ok(h.commands.some(c => c.args.includes('https://example.com/state')));
  const report = h.requests.filter(r => r.url.endsWith('/status')).at(-1);
  assert.equal(JSON.parse(report.options.body).stopId, stopId);
  assert.equal(report.options.headers['X-Agent-Launch'], 'launch');
});
