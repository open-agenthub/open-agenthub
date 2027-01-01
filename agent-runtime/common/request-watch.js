'use strict';

const fs = require('node:fs');

// Takes an approval request back when the call it belongs to is gone (#1095). A person who interrupts the
// agent ends the hook that waits for the answer, and Codex kills it without a chance to say so. The card then
// stayed for half an hour, and answering it did nothing. So the session agent watches the process.
//
// One request goes with its own process, never all of a session: an agent in the background can still
// wait for its answer when the main turn is interrupted.
const LOOK_MS = 2000;
// The hub expires what is left after this time anyway.
const GIVE_UP_MS = 35 * 60_000;

/**
 * When the process started, in clock ticks since boot; null when it is gone or belongs to another user, and undefined
 * when that cannot be said right now. Too many open files, for example, must not look like an ended process:
 * the request of a call that still waits would be taken back.
 */
function startOf(pid, fsImpl = fs, uid = process.getuid?.()) {
  let stat;
  try {
    if (uid !== undefined && fsImpl.statSync(`/proc/${pid}`).uid !== uid) return null;
    stat = fsImpl.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) { return ['ENOENT', 'ESRCH'].includes(error.code) ? null : undefined; }
  // The name of the program is in parentheses and can contain anything, spaces and parentheses too.
  const [, state, start] = /^\d+ \(.*\) ([A-Za-z]) (?:-?\d+ ){18}(\d+) /s.exec(stat) ?? [];
  if (!state) return undefined;
  return state === 'Z' || state === 'X' ? null : start;
}

/** `withdraw(id)` resolves to true once the hub has taken note. */
function createRequestWatch({ withdraw, now = Date.now, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, startOfImpl = startOf }) {
  const open = new Map();
  let timer = null, busy = false;
  async function look() {
    if (busy) return;
    busy = true;
    try {
      for (const [id, entry] of open) {
        if (entry.goneAt === null) {
          // A process id is used again; together with the start time it is not.
          const start = startOfImpl(entry.pid);
          if (start === undefined) continue;
          // It could not be read when the hook reported, and the hook was waiting then.
          entry.start ??= start;
          if (start !== null && start === entry.start) continue;
          entry.goneAt = now();
        }
        if (await withdraw(id).catch(() => false) || now() - entry.goneAt > GIVE_UP_MS) open.delete(id);
      }
    } finally {
      busy = false;
      if (!open.size && timer !== null) { clearIntervalImpl(timer); timer = null; }
    }
  }
  return {
    /** From the hook, while it waits for this call: so its process is there. */
    add(id, pid) {
      const start = startOfImpl(pid);
      if (start === null) return false;
      open.set(id, { pid, start, goneAt: null });
      if (timer === null) { timer = setIntervalImpl(look, LOOK_MS); timer?.unref?.(); }
      return true;
    },
    /** The hook has an answer, has taken the request back itself, or has handed it on. */
    done(id) { if (open.get(id)?.goneAt === null) open.delete(id); }
  };
}

module.exports = { createRequestWatch, startOf };
