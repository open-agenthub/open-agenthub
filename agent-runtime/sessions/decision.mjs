// The agent's side of a decision request (docs/decision-requests.md). The question goes to the
// web app's inbox and the chat relays; a person who may decide for this session answers there,
// and this side only polls for the answer.
//
// Unlike secret_request, giving up the wait does not close the request: a person who answers an
// hour later still meant it, and the agent can pick the answer up with decision_wait. The request
// ends when it is answered, when its own deadline passes, or when the agent withdraws it.

const POLL_MS = 3_000;
const DEFAULT_WAIT_MINUTES = 10;
const MAX_WAIT_MINUTES = 30;

const HINT = 'Nobody has answered yet. The request stays open: call decision_wait with this id to '
  + 'keep waiting, or carry on with other work and check back later.';

function waitBound(input) {
  const minutes = Number(input.waitMinutes ?? DEFAULT_WAIT_MINUTES);
  return Math.min(MAX_WAIT_MINUTES, Math.max(0, Number.isFinite(minutes) ? minutes : DEFAULT_WAIT_MINUTES));
}

// An index belongs to the offering tool process. Keep that copy local and bounded across waits.
const pending = new WeakMap();

function remember(client, id, input) {
  const requests = pending.get(client) ?? new Map();
  const labels = new Map();
  for (const label of input.options ?? []) {
    const key = label.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, 100);
    if (key && !labels.has(key)) labels.set(key, label);
  }
  requests.set(id, { question: input.question, labels: [...labels.values()] });
  if (requests.size > 64) requests.delete(requests.keys().next().value);
  pending.set(client, requests);
}

function result(client, answer) {
  if (answer?.status === 'pending') return { id: answer.id, status: 'pending', note: HINT };
  const own = pending.get(client)?.get(answer?.id);
  pending.get(client)?.delete(answer?.id);
  const out = { id: answer?.id, status: answer?.status ?? 'unknown' };
  if (answer?.status === 'answered') {
    out.answer = answer.answer;
    if (Number.isInteger(answer.option)) {
      out.option = answer.option;
      out.answer ??= own?.labels[answer.option];
    }
    else {
      // Said in words, not only by a missing index: an agent that expects one of its options would
      // otherwise match the text against them and take the nearest one for the decision.
      out.freeText = true;
      if (answer.question ?? own?.question) out.question = answer.question ?? own.question;
      out.note = `The person answered in their own words: ${answer.answer}`;
    }
    if (answer.answeredBy) out.answeredBy = answer.answeredBy;
    if (answer.answeredVia) out.answeredVia = answer.answeredVia;
  }
  return out;
}

async function poll(client, first, input, options) {
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? POLL_MS;
  const deadline = now() + waitBound(input) * 60_000;
  let answer = first;
  while (answer?.status === 'pending' && now() < deadline) {
    await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
    answer = await client.decisionStatus(answer.id);
  }
  return result(client, answer);
}

/** Opens a request and waits up to `waitMinutes` for the answer. */
export async function requestDecision(client, input, options = {}) {
  const created = await client.decisionRequest({
    question: input.question,
    options: input.options,
    allowText: input.allowText,
    context: input.context,
    urgency: input.urgency,
    deadlineMinutes: input.deadlineMinutes
  });
  if (created?.id) remember(client, created.id, input);
  return poll(client, created, input, options);
}

/** Waits again on a request that was still open when decision_request returned. */
export async function waitDecision(client, input, options = {}) {
  return poll(client, await client.decisionStatus(input.id), input, options);
}

export async function cancelDecision(client, input) {
  return result(client, await client.decisionCancel(input.id));
}
