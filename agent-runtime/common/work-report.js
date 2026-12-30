'use strict';

// Tells the hub that the agent works, so that a session with a self-deletion deadline is not
// deleted in the middle of it (docs/session-expiry.md). Repeated instead of one report at each end of
// a turn: a single lost report would delete a working session, or keep an idle one for ever. A
// pod that is gone stops reporting, and the countdown runs on.
//
// Nothing is sent while the agent is idle. Most sessions are, most of the time, and the hub would
// only learn what the missing report already says.

// The hub waits for reports by the same number (SessionActivity.ReportInterval).
const REPORT_MS = 30_000;
// A turn that does nothing for this long hangs, and must not keep its session for ever.
const MAX_WITHOUT_PROGRESS_MS = 24 * 60 * 60_000;
const SEND_TIMEOUT_MS = 10_000;

/**
 * send(state) posts one report. sample() returns { state, mark }: what the agent does as the
 * Workspace shows it, and a text that changes only when the agent got something done.
 */
function createWorkReport({ now, send, sample }) {
  let reported = false;
  let lastSentAt = 0;
  let mark = null;
  let progressAt = 0;
  let sending = false;
  let again = false;

  async function deliver(state) {
    // One at a time. What changed meanwhile is looked at again afterwards.
    sending = true;
    try { await send(state); } catch {}
    sending = false;
    if (again) { again = false; check(); }
  }

  /** On every change and at least every REPORT_MS. Cheap when there is nothing to report. */
  function check() {
    if (sending) { again = true; return; }
    const current = sample();
    if (current.state !== 'working') {
      mark = null;
      if (!reported) return;
      reported = false;
      void deliver(current.state === 'waiting' ? 'waiting' : 'idle');
      return;
    }
    if (mark === null || current.mark !== mark) { mark = current.mark; progressAt = now(); }
    if (now() - progressAt >= MAX_WITHOUT_PROGRESS_MS) { reported = false; return; }
    if (reported && now() - lastSentAt < REPORT_MS) return;
    reported = true;
    lastSentAt = now();
    void deliver('working');
  }

  return { check };
}

module.exports = { createWorkReport, REPORT_MS, MAX_WITHOUT_PROGRESS_MS, SEND_TIMEOUT_MS };
