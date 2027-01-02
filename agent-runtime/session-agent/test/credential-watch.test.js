'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { scheduleCredentialChecks, SHUTDOWN_FLUSH_MS } = require('../../common/credential-watch');

test('the last read waits for an active upload and sees a later renewal', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reads = [];
  let version = 1;
  const watcher = scheduleCredentialChecks(async () => {
    reads.push(version);
    started.resolve();
    await release.promise;
  });
  try {
    await started.promise;
    version = 2;
    const final = watcher.flush();
    await Promise.resolve();
    assert.deepEqual(reads, [1]);
    release.resolve();
    await final;
    assert.deepEqual(reads, [1, 2]);
  } finally {
    watcher.stop();
  }
});

test('one deadline covers both the active upload and the final read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  let reads = 0;
  const watcher = scheduleCredentialChecks(() => ++reads === 1 ? first.promise : second.promise);
  try {
    const final = watcher.flush();
    t.mock.timers.tick(SHUTDOWN_FLUSH_MS - 1);
    first.resolve();
    await watcher.ready;
    assert.equal(reads, 2);
    t.mock.timers.tick(1);
    await final;
  } finally {
    second.resolve();
    watcher.stop();
  }
});
