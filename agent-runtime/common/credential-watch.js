'use strict';

const SHUTDOWN_FLUSH_MS = 5_000;

function scheduleCredentialChecks(check, {
  intervalMs = 30_000, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, unrefTimer = true
} = {}) {
  let stopped = false;
  let active = Promise.resolve();
  function run() {
    if (!stopped) return check();
  }
  function poll() {
    active = active.then(run, run);
    return active;
  }
  const ready = poll();
  const timer = setIntervalImpl(poll, intervalMs);
  if (unrefTimer) timer?.unref?.();
  return {
    ready,
    poll,
    async flush() {
      if (stopped) return;
      // The file may have changed since the active upload read it. Queue another
      // read behind that upload and give both the same shutdown deadline.
      let deadline;
      try {
        await Promise.race([poll(), new Promise(resolve => {
          deadline = setTimeout(resolve, SHUTDOWN_FLUSH_MS);
        })]);
      } finally {
        clearTimeout(deadline);
      }
    },
    stop() {
      stopped = true;
      clearIntervalImpl(timer);
    }
  };
}

function flushOnExit(watcher) {
  let exiting = false;
  async function finish() {
    if (exiting) return;
    exiting = true;
    try {
      await watcher.flush();
    } finally {
      watcher.stop();
      process.exit(0);
    }
  }
  process.on('SIGTERM', finish);
  process.on('SIGINT', finish);
}

module.exports = { scheduleCredentialChecks, flushOnExit, SHUTDOWN_FLUSH_MS };
