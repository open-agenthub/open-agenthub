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
// How long the last report of a turn is repeated while the hub does not take it: a whole night, because what
// is lost otherwise is a session. Never less often than REPORT_MS: after an outage the hub deletes nothing for
// only two minutes (SessionActivity.ReportGrace), and the report has to arrive within them.
const MAX_END_REPEAT_MS = 24 * 60 * 60_000;

/**
 * send(state) posts one report and says what became of it: 'taken', 'refused' (this pod is replaced, or the
 * hub is an older one: asking again changes nothing) or 'lost'. sample() returns { state, mark }: what the agent does as the
 * Workspace shows it, and a text that changes only when the agent got something done.
 */
function createWorkReport({ now, send, sample }) {
  // The hub was told that the agent works, and has not yet taken the report that it stopped.
  let owed = false;
  let endedAt = null;
  let lastSentAt = 0;
  let mark = null;
  let progressAt = 0;
  let sending = false;
  let again = false;

  async function deliver(state) {
    // One at a time. What changed meanwhile is looked at again afterwards.
    sending = true;
    lastSentAt = now();
    let result = 'lost';
    try { result = await send(state); } catch {}
    sending = false;
    if (state !== 'working' && result !== 'lost') owed = false;
    if (again) { again = false; check(); }
  }

  /** On every change and at least every REPORT_MS. Cheap when there is nothing to report. */
  function check() {
    if (sending) { again = true; return; }
    const current = sample();
    if (current.state !== 'working') {
      mark = null;
      if (!owed) return;
      // Repeated until the hub takes it. If the agent asked while the hub was away, the hub otherwise counts from
      // the last report before the outage and deletes the session with a question nobody could see.
      if (endedAt === null) endedAt = now();
      else if (now() - lastSentAt < REPORT_MS) return;
      if (now() - endedAt > MAX_END_REPEAT_MS) { owed = false; return; }
      void deliver(current.state === 'waiting' ? 'waiting' : 'idle');
      return;
    }
    if (mark === null || current.mark !== mark) { mark = current.mark; progressAt = now(); }
    if (now() - progressAt >= MAX_WITHOUT_PROGRESS_MS) { owed = false; return; }
    if (owed && endedAt === null && now() - lastSentAt < REPORT_MS) return;
    owed = true;
    endedAt = null;
    void deliver('working');
  }

  return { check };
}

module.exports = { createWorkReport, REPORT_MS, MAX_WITHOUT_PROGRESS_MS, SEND_TIMEOUT_MS, MAX_END_REPEAT_MS };
