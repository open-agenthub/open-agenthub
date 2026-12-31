// Feed raw local PTY captures through the runtime, including its real screen and callback
// code. A cleaned text dump loses erases, cursor moves and the transcript view.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');
const { createHarness, requestHttp, FakeSocket } = require('../../agent-runtime/session-agent/test/common-server-harness');
const { terminalApprovals } = require('../../agent-runtime/claude/driver');

async function replay(folder) {
  const calls = [];
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'proof', AGENTHUB_CALLBACK_URL: 'https://example.com' },
    { turnHooks: true, terminalApprovals }, { fetchResponse(url, options) {
      if (url.endsWith('/terminal-approval')) calls.push(JSON.parse(options.body));
      return { ok: true };
    } });
  const viewer = new FakeSocket();
  h.runtime.webSocketServer.connect(viewer, '/');
  viewer.emit('message', JSON.stringify({ type: 'resize', cols: 140, rows: 45 }));
  const turn = event => requestHttp(h, 'POST', '/agenthub/turn', { 'X-Agent-Token': 'proof', 'Content-Type': 'application/json' },
    JSON.stringify({ event }), '127.0.0.1');
  await turn('prompt');
  const hooks = fs.readFileSync(folder + '/events.log', 'utf8').match(/HOOK PermissionRequest/g) || [];
  assert.ok(hooks.length);
  for (const _ of hooks) await turn('permission');
  const check = h.intervals.find(i => i.ms === 300).callback;
  async function draw(file) {
    h.terminals[0].emitData(fs.readFileSync(folder + '/' + file, 'utf8'));
    await sleep(300);
    check();
    await sleep(300);
    check();
  }
  await draw('before');
  assert.deepEqual(calls.map(c => c.open), [true], folder);
  if (fs.existsSync(folder + '/middle')) {
    await draw('middle');
    if (folder.endsWith('/history')) {
      assert.deepEqual(calls.map(c => c.open), [true, false]);
      await draw('after');
      assert.deepEqual(calls.map(c => c.open), [true, false, true]);
      assert.notEqual(calls[0].waitId, calls[2].waitId);
      console.log(folder, 'reopened after transcript');
      return;
    }
    assert.deepEqual(calls.map(c => c.open), [true]);
  }
  await draw('after');
  assert.deepEqual(calls, [{ waitId: calls[0].waitId, open: true }, { waitId: calls[0].waitId, open: false }], folder);
  console.log(folder, hooks.length, 'hooks, one matching open and close');
}

(async () => {
  assert.ok(process.argv.length > 2);
  for (const folder of process.argv.slice(2)) await replay(folder);
})();
