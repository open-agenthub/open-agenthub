'use strict';

// The agent's side of decision_request (docs/decision-requests.md): it opens a request, waits a
// bounded time for a person's answer, and leaves the request open when nobody answered in time.

const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../../sessions/decision.mjs');

function fakeClient(answers) {
  const calls = [];
  return {
    calls,
    async decisionRequest(body) { calls.push(['create', body]); return answers.create; },
    async decisionStatus(id) { calls.push(['status', id]); return answers.status.shift() ?? { id, status: 'pending' }; },
    async decisionCancel(id) { calls.push(['cancel', id]); return answers.cancel; }
  };
}

function clock() {
  let t = 0;
  return { now: () => t, sleep: async ms => { t += ms; } };
}

test('decision_request sends the question and returns the answer with who gave it', async () => {
  const { requestDecision } = await load();
  const client = fakeClient({
    create: { id: 'd1', status: 'pending' },
    status: [{ id: 'd1', status: 'pending' },
      { id: 'd1', status: 'answered', answer: 'Ship it', option: 0, answeredBy: 'alice', answeredVia: 'web', resolvedAt: 'x' }]
  });
  const result = await requestDecision(client,
    { question: 'Deploy now?', options: ['Ship it', 'Wait'], context: 'Tests pass.', urgency: 'high', deadlineMinutes: 60 },
    { ...clock(), pollMs: 1000 });

  assert.deepEqual(client.calls[0], ['create', {
    question: 'Deploy now?', options: ['Ship it', 'Wait'], allowText: undefined, context: 'Tests pass.',
    urgency: 'high', deadlineMinutes: 60
  }]);
  assert.deepEqual(result, { id: 'd1', status: 'answered', answer: 'Ship it', option: 0, answeredBy: 'alice', answeredVia: 'web' });
});

test('an answer in the person\'s own words is marked as one, with the question it answers', async () => {
  const { waitDecision } = await load();
  const typed = { id: 'd7', status: 'answered', question: 'Notify whom?', answer: 'Only me, and only at night', option: null, answeredBy: 'alice', answeredVia: 'slack' };
  assert.deepEqual(await waitDecision(fakeClient({ status: [typed] }), { id: 'd7' }, clock()), {
    id: 'd7', status: 'answered', answer: 'Only me, and only at night', freeText: true, question: 'Notify whom?',
    note: 'The person answered in their own words: Only me, and only at night', answeredBy: 'alice', answeredVia: 'slack'
  });
  // A chosen option carries none of it, so an agent can tell the two apart.
  const chosen = await waitDecision(fakeClient({ status: [{ ...typed, answer: 'Both', option: 0 }] }), { id: 'd7' }, clock());
  assert.equal(chosen.option, 0);
  assert.equal('freeText' in chosen || 'note' in chosen, false);
});

test('an unanswered request stays open and says how to keep waiting', async () => {
  const { requestDecision } = await load();
  const client = fakeClient({ create: { id: 'd2', status: 'pending' }, status: [] });
  const time = clock();
  const result = await requestDecision(client, { question: 'Which DB?', waitMinutes: 1 }, { ...time, pollMs: 3000 });

  assert.equal(result.status, 'pending');
  assert.equal(result.id, 'd2');
  assert.match(result.note, /decision_wait/);
  assert.equal(time.now(), 60_000);
  // Giving up the wait does not withdraw the request.
  assert.equal(client.calls.some(([kind]) => kind === 'cancel'), false);
});

test('the wait is capped at 30 minutes and 0 only checks', async () => {
  const { waitDecision } = await load();
  const capped = clock();
  await waitDecision(fakeClient({ status: [] }), { id: 'd3', waitMinutes: 500 }, { ...capped, pollMs: 60_000 });
  assert.equal(capped.now(), 30 * 60_000);

  const once = fakeClient({ status: [] });
  const result = await waitDecision(once, { id: 'd3', waitMinutes: 0 }, { ...clock() });
  assert.equal(result.status, 'pending');
  assert.deepEqual(once.calls, [['status', 'd3']]);
});

test('an expired, cancelled or raced request reports its final state', async () => {
  const { waitDecision, cancelDecision } = await load();
  assert.deepEqual(await waitDecision(fakeClient({ status: [{ id: 'd4', status: 'expired' }] }), { id: 'd4' }, clock()),
    { id: 'd4', status: 'expired' });
  assert.deepEqual(await cancelDecision(fakeClient({ cancel: { id: 'd5', status: 'cancelled' } }), { id: 'd5' }),
    { id: 'd5', status: 'cancelled' });
  // A person answered just before the agent withdrew: the answer wins and is reported.
  assert.deepEqual(await cancelDecision(fakeClient({ cancel: { id: 'd6', status: 'answered', answer: 'no', option: null } }), { id: 'd6' }),
    { id: 'd6', status: 'answered', answer: 'no', freeText: true, note: 'The person answered in their own words: no' });
});

test('Codex gets a tool timeout on agenthub_sessions long enough for the longest wait', () => {
  const { builtinToml } = require('../../codex/mcp-config');
  const toml = builtinToml({ AGENTHUB_SPAWN_MCP_ENABLED: '1', AGENTHUB_BROWSER_ENABLED: '1' }, '/usr/local/bin/node');
  const sessions = toml.split('\n\n').find(block => block.includes('[mcp_servers.agenthub_sessions]'));
  const seconds = Number(/tool_timeout_sec = (\d+)/.exec(sessions)[1]);
  assert.ok(seconds > 30 * 60, `${seconds}s must exceed the 30-minute wait`);
  const browser = toml.split('\n\n').find(block => block.includes('[mcp_servers.agenthub_browser]'));
  assert.match(browser, /tool_timeout_sec = 1860/);
});

test('the requesting runtime supplies labels and the original question across waits', async () => {
  const { requestDecision, waitDecision } = await load();
  const choice = { id: 'd1', status: 'answered', option: 1, answer: null };
  const client = fakeClient({ create: { id: 'd1', status: 'pending' }, status: [choice, { ...choice, option: null, answer: 'Later' }] });
  const input = { question: 'Which?', options: ['A', ' ', 'A', 'B'], waitMinutes: 0 };
  await requestDecision(client, input);
  assert.equal((await waitDecision(client, { id: 'd1' })).answer, 'B');
  await requestDecision(client, input);
  assert.equal((await waitDecision(client, { id: 'd1' })).question, 'Which?');
  const fresh = await waitDecision(fakeClient({ status: [choice] }), { id: 'd1' });
  assert.equal(fresh.option, 1);
  assert.equal(fresh.answer, undefined);
});
