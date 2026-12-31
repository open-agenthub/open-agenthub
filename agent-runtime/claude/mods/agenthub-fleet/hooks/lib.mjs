// The mod's logic without the mods API: what a message looks like once it is in the prompt,
// what the status line and /inbox say, and which messages a poll should submit, abort for,
// or hold. Kept apart from register.js so the session-agent suite can test it with node:test;
// the hooks module itself only runs under `claude plugin test`.

/** The prompt text a fleet message becomes — the same header the session agent types into a
 * terminal, so a transcript reads the same whichever channel delivered it. */
export function formatFleetMessage(message) {
  const header = message.from
    ? '[AgentHub message from agent "' + (message.fromTitle || message.from) + '" (' + message.from + ')]'
    : '[AgentHub message from outside the fleet]';
  return header + '\n' + message.body;
}

/** Reads the session agent's inbox answer defensively: anything that is not a message with a
 * non-empty body is dropped rather than submitted as a prompt. */
export function parseInbox(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return []; }
  const list = parsed && Array.isArray(parsed.messages) ? parsed.messages : [];
  return list
    .filter(entry => entry && typeof entry === 'object' && typeof entry.body === 'string' && entry.body.trim())
    .map(entry => ({
      id: typeof entry.id === 'string' ? entry.id : '',
      from: typeof entry.from === 'string' && entry.from ? entry.from : null,
      fromTitle: typeof entry.fromTitle === 'string' && entry.fromTitle ? entry.fromTitle : null,
      body: entry.body,
      priority: entry.priority === true,
      interrupt: entry.interrupt === true
    }));
}

/**
 * Sorts one poll's messages into what happens now and what waits. `abort` is true when any
 * priority message asks for an interrupt while a turn runs — one abort serves them all, since
 * the turn is gone after the first. Priority messages are submitted in arrival order.
 *
 * Plain messages, together with those `held` from earlier polls, are `release`d as one
 * prompt of their own when no turn runs, and otherwise keep `waiting` for the turn to end (or
 * to ride along with a prompt the person sends meanwhile). Holding them for the person's next
 * prompt alone is what #98 was: the session agent had already answered "queued-for-mod", the
 * hub had marked them delivered, and an idle agent that nobody typed to never saw them.
 */
export function planDelivery(messages, turnRunning, held = []) {
  const submit = messages.filter(message => message.priority);
  const plain = [...held, ...messages.filter(message => !message.priority)];
  const abort = turnRunning && submit.some(message => message.interrupt);
  return turnRunning
    ? { submit, release: [], waiting: plain, abort }
    : { submit, release: plain, waiting: [], abort };
}

/**
 * The priority messages appended into a running turn that no model request read (#390):
 * `appended` holds each with the main loop's request count at its append, `steps` is the last
 * request the model began to answer. One appended while the turn's last answer streamed has no
 * request after it, and nothing would read it until someone starts another turn. Its row does
 * have an assistant message after it in the transcript, the answer that was already streaming,
 * so the transcript cannot tell; the request count can.
 */
export function unreadAppends(appended, steps) {
  return appended.filter(item => item.step >= steps).map(item => item.message);
}

/**
 * Whether a part of a model request's stream shows that the model answered. A request the API
 * refused does not throw: it ends like any other, with bookkeeping parts only and no stop reason.
 */
export function isAnswer(part) {
  return part.done ? !!part.value?.stopReason : !!part.value && part.value.kind !== 'engine';
}

/** The prompt that starts a turn for unread appended messages. Their rows are already in the
 * conversation, and the request carries them; the prompt only points there, so the model does
 * not read each message twice. */
export function unreadNotice(messages) {
  const senders = messages.map(message => message.from
    ? 'agent "' + (message.fromTitle || message.from) + '" (' + message.from + ')'
    : 'outside the fleet');
  return messages.length === 1
    ? 'The AgentHub message from ' + senders[0] + ' above arrived while your last answer was being written.'
    : 'The ' + messages.length + ' AgentHub messages above (from ' + senders.join(', ') + ') arrived while your last answer was being written.';
}

// ---- usage limits (docs/account-limits.md) ---------------------------------------------------

export const DEFAULT_LIMIT_THRESHOLD = 100;

/** The percent at which a rate-limit window counts as exhausted: AGENTHUB_LIMIT_THRESHOLD,
 * bounded to 1..100; anything unreadable is the limit itself. */
export function parseThreshold(text) {
  const value = Number.parseFloat(String(text ?? '').trim());
  if (!Number.isFinite(value) || value < 1) return DEFAULT_LIMIT_THRESHOLD;
  return Math.min(100, value);
}

/** One report per window and reset time: the key the dedupe set holds. */
export function limitKey(window) {
  return window.kind + '|' + (window.resetsAt || '');
}

/**
 * Which of a usage reading's windows to report to the session agent: those at or past the
 * threshold that have not been reported for this reset yet. `reported` is the set of keys
 * already sent; the caller adds the returned keys once the posts went out. A window that stays
 * at 100 % raises session.measure after every turn, and the hub needs to hear it once.
 */
export function planLimitReports(rateLimits, threshold, reported) {
  const reports = [];
  const list = Array.isArray(rateLimits) ? rateLimits : [];
  for (const window of list) {
    if (!window || typeof window !== 'object' || typeof window.kind !== 'string') continue;
    if (typeof window.percentUsed !== 'number' || !Number.isFinite(window.percentUsed)) continue;
    if (window.percentUsed < threshold) continue;
    const resetsAt = typeof window.resetsAt === 'string' && window.resetsAt ? window.resetsAt : null;
    const report = { kind: window.kind, percentUsed: window.percentUsed, resetsAt };
    if (reported && reported.has(limitKey(report))) continue;
    reports.push(report);
  }
  return reports;
}

export function inboxStatus(count) {
  return '📨 ' + count + ' fleet message' + (count === 1 ? '' : 's') + ' — /inbox';
}

/** What /inbox prints, what a prompt.submit hook attaches, and the prompt released waiting
 * messages become: every message, headed. */
export function inboxText(messages) {
  if (!messages.length) return 'No fleet messages are waiting.';
  return messages.map(formatFleetMessage).join('\n\n');
}
