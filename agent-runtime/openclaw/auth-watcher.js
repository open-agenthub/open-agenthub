'use strict';

const fs = require('node:fs');

const { KnownHashes, baselineFile, sha256 } = require('../common/credential-install');
const { exportStore, validStore } = require('./sign-in');

const MAX_CREDENTIAL_BYTES = 64 * 1024;
// Below the time the server waits for it (WATCHER_FLUSH_WAIT_MS).
const SHUTDOWN_FLUSH_MS = 5000;

// The sign-ins as OpenClaw 2026.12 stores and imports them:
// { version?: number, profiles: { [id]: credential }, order?: { [provider]: string[] } }
function validCredential(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_CREDENTIAL_BYTES) return false;
  try {
    return validStore(JSON.parse(buffer.toString('utf8')));
  } catch {
    return false;
  }
}

function watchCredential(options) {
  const {
    source, callbackUrl, callbackToken, intervalMs = 30_000,
    fetchImpl = globalThis.fetch, logger = console,
    fsImpl = fs, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval,
    unrefTimer = true, expectCreate = false, baselineHash, baselineFile: baselinePath,
    exportImpl = exportStore
  } = options || {};
  if (!source || !callbackUrl || !callbackToken || typeof fetchImpl !== 'function') {
    throw new Error('Credential watcher requires source, callback URL, callback token, and fetch');
  }

  const hasBaseline = typeof baselineHash === 'string' && /^[a-f0-9]{64}$/.test(baselineHash);
  let initialized = hasBaseline;
  // Everything in here has either been uploaded or was installed by the hub itself (the
  // entrypoint's restore, or a swap by the session agent) and must not be echoed back.
  const known = new KnownHashes(hasBaseline ? baselineHash : undefined);
  let stopped = false;
  let unreadable = false;
  let active = Promise.resolve();

  async function readBounded() {
    let handle;
    try {
      handle = await fsImpl.promises.open(source, 'r');
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_CREDENTIAL_BYTES) return null;
      const body = await handle.readFile();
      return body.length <= MAX_CREDENTIAL_BYTES ? body : null;
    } finally {
      if (handle) await handle.close();
    }
  }

  async function runPoll() {
    if (stopped) return;
    if (baselinePath && known.adopt(baselinePath, fsImpl)) initialized = true;
    // OpenClaw keeps a renewed sign-in in its database; copy it into the watched file before each look.
    try {
      if (typeof exportImpl === 'function') exportImpl();
      unreadable = false;
    } catch (error) {
      // The hub keeps the last sign-in it has. Said once, not every 30 seconds.
      if (!unreadable) logger.warn('[openclaw-auth] A renewed sign-in cannot be read: ' + error.message);
      unreadable = true;
    }

    let body;
    try {
      body = await readBounded();
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        initialized = true;
        return;
      }
      logger.warn('[openclaw-auth] Credential file could not be checked.');
      return;
    }
    if (!body || !validCredential(body)) {
      initialized = true;
      return;
    }

    const hash = sha256(body);
    if (!initialized) {
      initialized = true;
      if (!expectCreate) {
        known.add(hash);
        return;
      }
    }
    if (known.has(hash)) return;

    try {
      const response = await fetchImpl(callbackUrl.replace(/\/$/, '') + '/openclaw-credentials', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Token': callbackToken },
        body
      });
      if (!response || !response.ok) throw new Error('Credential upload rejected');
      known.add(hash);
      logger.info('[openclaw-auth] Credential backup updated.');
    } catch {
      logger.warn('[openclaw-auth] Credential backup failed; it will be retried.');
    }
  }

  function poll() {
    active = active.then(runPoll, runPoll);
    return active;
  }

  const ready = poll();
  const timer = setIntervalImpl(poll, intervalMs);
  if (unrefTimer && timer && typeof timer.unref === 'function') timer.unref();
  return {
    ready,
    poll,
    /** One last look before the pod goes away. A provider can spend the old token when it renews one, and OpenClaw's database is not saved. */
    async flush() {
      if (stopped) return;
      await Promise.race([poll(), new Promise(resolve => setTimeout(resolve, SHUTDOWN_FLUSH_MS).unref?.())]);
    },
    stop() {
      stopped = true;
      clearIntervalImpl(timer);
    }
  };
}

if (require.main === module) {
  const watcher = watchCredential({
    source: process.env.OPENCLAW_AUTH_FILE,
    baselineFile: baselineFile(process.env),
    callbackUrl: process.env.AGENTHUB_CALLBACK_URL,
    callbackToken: process.env.AGENTHUB_CALLBACK_TOKEN,
    expectCreate: process.env.AGENTHUB_OPENCLAW_AUTH_EXPECT_CREATE === '1',
    baselineHash: process.env.AGENTHUB_OPENCLAW_AUTH_BASELINE_SHA256,
    unrefTimer: false
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, async () => {
      await watcher.flush();
      watcher.stop();
      process.exit(0);
    });
  }
}

module.exports = { watchCredential, validCredential, MAX_CREDENTIAL_BYTES };
