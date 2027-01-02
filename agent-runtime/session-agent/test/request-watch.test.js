'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRequestWatch, startOf } = require('../../common/request-watch');

function rig({ hub = () => true } = {}) {
  const processes = { 10: 'a', 11: 'b' }, withdrawn = [];
  let time = 0, look = null;
  const watch = createRequestWatch({ now: () => time, startOfImpl: pid => pid in processes ? processes[pid] : null, setIntervalImpl: callback => { look = callback; return {}; }, clearIntervalImpl: () => { look = null; },
    withdraw: async id => { withdrawn.push(id); return hub(withdrawn.length); } });
  return { processes, withdrawn, watch, look: () => look?.(), watching: () => look !== null, pass: ms => { time += ms; } };
}

test('a request goes with its own process, and no other one', async () => {
  const r = rig();
  assert.ok(r.watch.add('main', 10));
  assert.ok(r.watch.add('background', 11));
  await r.look();
  assert.deepEqual(r.withdrawn, []);
  delete r.processes[10];
  await r.look(); await r.look();
  assert.deepEqual(r.withdrawn, ['main']);
  assert.ok(r.watching());
  r.watch.done('background');
  await r.look();
  assert.ok(!r.watching());
  assert.deepEqual(r.withdrawn, ['main']);
});

test('a process id that is used again is another process', async () => {
  const r = rig();
  r.watch.add('one', 10);
  r.processes[10] = 'later';
  await r.look();
  assert.deepEqual(r.withdrawn, ['one']);
});

test('what ended by itself is left alone, and a process that cannot be seen is not watched', async () => {
  const r = rig();
  r.watch.add('one', 10);
  r.watch.done('one');
  delete r.processes[10];
  await r.look();
  assert.equal(r.watch.add('two', 99), false);
  assert.deepEqual(r.withdrawn, []);
  assert.ok(!r.watching());
});

test('a hub that is away is asked again, for as long as the hub keeps a request itself', async () => {
  const back = rig({ hub: n => { if (n === 1) throw new Error('away'); return n > 2; } });
  back.watch.add('one', 10);
  delete back.processes[10];
  for (let i = 0; i < 5; i++) await back.look();
  assert.equal(back.withdrawn.length, 3);
  const away = rig({ hub: () => false });
  away.watch.add('one', 10);
  delete away.processes[10];
  await away.look();
  away.pass(36 * 60_000);
  await away.look();
  assert.ok(!away.watching());
});

test('the start of a real process, its end, and one of another user', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-watch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A name that looks like the fields behind it. A script, because a copy of /bin/sleep does not run everywhere: where all
  // tools are one program, it goes by its name, does not know this one and ends at once (Ubuntu 26.04, #1169).
  const program = path.join(dir, 'a) Z 1 (b');
  fs.writeFileSync(program, '#!/bin/sh\necho runs\nread -r end\n', { mode: 0o755 });
  const child = spawn(program);
  // Also when a check fails: it waits for good, and the test run would wait with it.
  t.after(() => child.kill('SIGKILL'));
  await new Promise((done, fail) => { child.stdout.once('data', done); child.once('exit', () => fail(new Error('the program ended'))); });
  assert.match(fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8'), /^\d+ \(a\) Z 1 \(b\) /);
  const start = startOf(child.pid);
  assert.match(start, /^\d+$/);
  assert.equal(startOf(child.pid), start);
  assert.equal(startOf(child.pid, fs, process.getuid() + 1), null);
  child.kill('SIGKILL');
  await new Promise(done => child.once('exit', done));
  assert.equal(startOf(child.pid), null);
});

test('a process that cannot be read for a moment still runs', async () => {
  const r = rig();
  r.watch.add('one', 10);
  r.processes[10] = undefined;
  await r.look(); await r.look();
  assert.deepEqual(r.withdrawn, []);
  r.processes[10] = 'a';
  await r.look();
  assert.deepEqual(r.withdrawn, []);
  delete r.processes[10];
  await r.look();
  assert.deepEqual(r.withdrawn, ['one']);
  // Also when it could not be read at the hook's report: its start is learned later.
  r.processes[11] = undefined;
  assert.ok(r.watch.add('two', 11));
  await r.look();
  r.processes[11] = 'b';
  await r.look();
  r.processes[11] = 'later';
  await r.look();
  assert.deepEqual(r.withdrawn, ['one', 'two']);
});

test('only a missing or ended process is gone, not one that cannot be read', () => {
  const line = `7 (node) S ${Array(18).fill(1).join(' ')} 4242 5 6\n`;
  const read = text => startOf(7, { statSync: () => ({ uid: 5 }), readFileSync: () => { if (text instanceof Error) throw text; return text; } }, 5);
  const failed = code => Object.assign(new Error(code), { code });
  assert.equal(read(line), '4242');
  assert.equal(read(line.replace(' S ', ' Z ')), null);
  for (const code of ['ENOENT', 'ESRCH']) assert.equal(read(failed(code)), null, code);
  for (const code of ['EMFILE', 'ENFILE', 'EACCES', 'EIO']) assert.equal(read(failed(code)), undefined, code);
  for (const text of ['', '7 (no', '7 (node) S 1 2', line.slice(0, 48)]) assert.equal(read(text), undefined, text);
});
