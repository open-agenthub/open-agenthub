'use strict';

const { mkdtempSync, symlinkSync, rmSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { join, resolve } = require('node:path');
const assert = require('node:assert/strict');

// Pair the two runs in one process. A change in the host load should affect
// both samples, and the synchronous spawn assertion holds regardless of timing.
const scratch = mkdtempSync(join(require('node:os').tmpdir(), 'ordinary-start-'));
const log = console.log;
try {
  const base = execFileSync('git', ['rev-parse', '--verify', '--end-of-options',
    (process.argv[2] || '8d7a9e8fac5289bd59b25e5033898a83f80acf5f') + '^{commit}'], { encoding: 'utf8' }).trim();
  const archive = join(scratch, 'runtime.tar');
  execFileSync('git', ['archive', '-o', archive, base, 'agent-runtime']);
  execFileSync('tar', ['-xf', archive, '-C', scratch]);
  const runtime = 'agent-runtime/session-agent';
  symlinkSync(resolve(runtime, 'node_modules'), join(scratch, runtime, 'node_modules'));
  const runs = [scratch, process.cwd()].map(root =>
    require(join(root, runtime, 'test/common-server-harness.js')).createHarness);
  const samples = [[], []];
  console.log = () => {};
  for (let i = 0; i < 250; i++) {
    for (const index of i % 2 ? [1, 0] : [0, 1]) {
      const t = performance.now();
      const session = runs[index]({ AGENTHUB_PROMPT: 'Explain', AGENTHUB_CALLBACK_TOKEN: 'fixture',
        AGENTHUB_CALLBACK_URL: 'https://example.com/session' });
      const elapsed = performance.now() - t;
      assert.equal(session.spawns.length, 1);
      assert.ok(!session.requests.some(r => r.url.endsWith('/start-files')));
      if (i >= 50) samples[index].push(elapsed);
    }
  }
  for (const [index, values] of samples.entries()) {
    values.sort((a, b) => a - b);
    log(index ? 'current' : 'base', '200 starts, ms, median', values[99].toFixed(3), 'p95', values[189].toFixed(3));
  }
} finally {
  console.log = log;
  rmSync(scratch, { recursive: true, force: true });
}
