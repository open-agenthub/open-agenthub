'use strict';

const { setTimeout: pauseFor } = require('node:timers/promises');

// For the gates of Codex and OpenCode, as in Claude's pretooluse-hook.sh: the hub is away for seconds to
// minutes whenever it is updated, and a gate that gave up at once refused every tool call made meanwhile.
// What can pass is repeated, a refusal is not, and no answer stays a refusal in the end.
const MAX_SECONDS = 300;

/** An error of one call to the hub. `passing` says that repeating it can help. */
function hubError(message, passing) {
  return Object.assign(new Error(message), { passing });
}

/** Whether a status is no answer: the hub or what is in front of it is not ready. */
function isPassingStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

function retryMs(env = process.env) {
  const text = env.AGENTHUB_PERMISSION_RETRY_SECONDS ?? '';
  const seconds = /^\d{1,3}$/.test(text) ? Number(text) : MAX_SECONDS;
  return Math.min(seconds, MAX_SECONDS) * 1000;
}

/**
 * Tells the session agent something about an approval; whether it heard it. Any answer counts as heard: an older
 * session agent does not know every event, and asking again would not change that.
 */
async function tellAgent(body, env = process.env, fetchImpl = fetch) {
  const port = /^\d{1,5}$/.test(env.AGENTHUB_PORT || '') ? env.AGENTHUB_PORT : '7681';
  try {
    await fetchImpl(`http://127.0.0.1:${port}/agenthub/turn`, {
      method: 'POST',
      headers: { 'X-Agent-Token': env.AGENTHUB_CALLBACK_TOKEN || '', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(1000)
    });
    return true;
  } catch { return false; }
}

/**
 * Says that this wait for request `id` ended by itself (#1095). Tried three times: if it is lost, the session agent sees
 * an ended process and takes back a request that may have been handed on.
 */
async function endedByItself(id, env = process.env, fetchImpl = fetch, sleep = pauseFor) {
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(300);
    if (await tellAgent({ event: 'approval-request', id, done: true }, env, fetchImpl)) return;
  }
}

/** For the pod log. */
const reportWait = (waiting, seconds, env, fetchImpl) => tellAgent({ event: 'permission-retry', waiting, seconds }, env, fetchImpl);

/**
 * Runs `call` until it answers, fails for good, or `retryMs` (and `until`, if given) has passed since
 * the first try. Repeat only what is safe to send twice: a permission request needs its nonce.
 */
async function waitForHub(call, { env = process.env, fetchImpl = fetch, sleep = pauseFor, now = Date.now, until = Infinity } = {}) {
  const started = now();
  const end = Math.min(started + retryMs(env), until);
  let waiting = false;
  try {
    for (let pause = 1000; ; pause = Math.min(pause * 2, 10_000)) {
      try {
        return await call();
      } catch (error) {
        if (!error.passing || now() + pause >= end) throw error;
      }
      if (!waiting) {
        waiting = true;
        await reportWait(true, Math.round((now() - started) / 1000), env, fetchImpl);
      }
      await sleep(pause);
    }
  } finally {
    if (waiting) await reportWait(false, Math.round((now() - started) / 1000), env, fetchImpl);
  }
}

module.exports = { endedByItself, hubError, isPassingStatus, tellAgent, waitForHub };
