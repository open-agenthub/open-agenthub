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
