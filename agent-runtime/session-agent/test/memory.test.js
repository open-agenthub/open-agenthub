'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { memorySample } = require('../../common/memory');

test('partial cgroups keep available counters without turning missing values into zeros', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(memorySample(root), undefined);
  fs.writeFileSync(path.join(root, 'memory.stat'), 'anon 12\nfile 40\n');
  fs.writeFileSync(path.join(root, 'memory.events'), 'max 0\noom 1\noom_kill 2\n');
  const wire = () => JSON.parse(JSON.stringify(memorySample(root)));
  assert.deepEqual(wire(), { anon: 12, file: 40, max: 0, oom: 1, oomKill: 2 });
  fs.rmSync(path.join(root, 'memory.events'));
  fs.mkdirSync(path.join(root, 'memory'));
  fs.writeFileSync(path.join(root, 'memory/memory.usage_in_bytes'), '70');
  fs.writeFileSync(path.join(root, 'memory/memory.stat'), 'total_rss 30\ntotal_cache 35');
  assert.deepEqual(wire(), { current: 70, anon: 30, file: 35 });
});
