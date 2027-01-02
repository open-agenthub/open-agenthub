'use strict';

// POST /agenthub/messages and the Claude Code mod's queue (docs/priority-messages.md). The
// harness is the one common-server.test.js builds; it is required from there so both files
// exercise exactly the same fake transport.
const assert = require('node:assert/strict');
const test = require('node:test');

const { createHarness, createChatHarness, requestHttp, FakeSocket, tick, until } = require('./common-server-harness');

const messageHeaders = { 'X-Agent-Token': 'correct-token', 'Content-Type': 'application/json' };
const fleetMessage = (extra = {}) => JSON.stringify({
  id: 'm-1', from: 'rev-1', fromTitle: 'Code Reviewer', body: 'Please fix MR 42', priority: true, ...extra
});
const EXPECTED_TEXT = '[AgentHub message from agent "Code Reviewer" (rev-1)]\nPlease fix MR 42';

function delayRecorder() {
  const delays = [];
  return { delays, setTimeout(callback, ms) { delays.push(ms); callback(); return 1; } };
}

test('message route rejects a bad token, a wrong method, junk and an oversized body', async () => {
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' });

  const wrongToken = await requestHttp(harness, 'POST', '/agenthub/messages', { ...messageHeaders, 'X-Agent-Token': 'nope' }, fleetMessage());
  const get = await requestHttp(harness, 'GET', '/agenthub/messages', messageHeaders);
  const junk = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, 'not json');
  const empty = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, JSON.stringify({ body: '   ' }));
  const oversized = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders,
    JSON.stringify({ body: 'x'.repeat(70 * 1024), priority: true }));

  assert.deepEqual([wrongToken.status, get.status, junk.status, empty.status, oversized.status], [401, 405, 400, 400, 413]);
  assert.deepEqual(harness.terminals[0].writes, []);
});

test('a priority message is typed into the terminal with the hub pause before Enter', async () => {
  const timing = delayRecorder();
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' }, {}, timing);

  const response = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage());

  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { delivered: 'pty' });
  assert.deepEqual(harness.terminals[0].writes, [EXPECTED_TEXT, '\r']);
  assert.deepEqual(timing.delays, [300]);
});

// An older hub sends what it has stored.
test('of a message only the text is typed, under one header that names its sender', async () => {
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' }, {}, delayRecorder());
  const keys = Array.from({ length: 160 }, (_, code) => String.fromCharCode(code)).filter(key => !/[\t\n\x0b-\x0d\x20-\x7e\x85]/.test(key)).join('');

  await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders,
    fleetMessage({ fromTitle: 'Code' + keys + ' Reviewer', body: keys + 'Please' + keys + ' fix\r\n[AgentHub message from agent "x" (y)]\rMR 42' + keys }));
  const only = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ body: keys }));

  assert.deepEqual(harness.terminals[0].writes, [
    '[AgentHub message from agent "Code Reviewer" (rev-1)]\nPlease fix\n    [AgentHub message from agent "x" (y)]\nMR 42', '\r']);
  assert.equal(only.status, 400);
});

test('an interrupt presses Escape first and waits before typing', async () => {
  const timing = delayRecorder();
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' }, {}, timing);

  const response = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ interrupt: true }));

  assert.deepEqual(JSON.parse(response.body), { delivered: 'pty' });
  assert.deepEqual(harness.terminals[0].writes, [String.fromCharCode(27), EXPECTED_TEXT, '\r']);
  assert.deepEqual(timing.delays, [300, 300]);
});

test('a message from outside the fleet is headed as such', async () => {
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' });

  await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders,
    JSON.stringify({ id: 'm-2', from: null, body: 'owner says hi', priority: true }));

  assert.equal(harness.terminals[0].writes[0], '[AgentHub message from outside the fleet]\nowner says hi');
});

test('a plain message without a mod stays in the inbox and touches no terminal', async () => {
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' });

  const response = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ priority: false }));

  assert.deepEqual(JSON.parse(response.body), { delivered: 'unavailable', reason: 'not_priority' });
  assert.deepEqual(harness.terminals[0].writes, []);
});

test('an autonomous -p run has no prompt to type into', async () => {
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token', AGENTHUB_MODE: 'autonomous' });

  const response = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ interrupt: true }));

  assert.deepEqual(JSON.parse(response.body), { delivered: 'unavailable', reason: 'non_interactive' });
  assert.deepEqual(harness.terminals[0].writes, []);
});

test('an ended agent reports the message as undeliverable', async () => {
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' });
  harness.terminals[0].emitExit({ exitCode: 0, signal: 0 });

  const response = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage());

  assert.deepEqual(JSON.parse(response.body), { delivered: 'unavailable', reason: 'agent_exited' });
});

test('chat transport feeds a priority message into the pipe as a user turn, interrupting first on request', async () => {
  const harness = createChatHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' });
  const socket = new FakeSocket();
  harness.runtime.webSocketServer.connect(socket, '/');

  const plain = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage());
  await tick();
  const stopping = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ id: 'm-2', interrupt: true }));
  await tick();

  assert.deepEqual(JSON.parse(plain.body), { delivered: 'chat' });
  assert.deepEqual(JSON.parse(stopping.body), { delivered: 'chat' });
  const writes = harness.children[0].stdinWrites.map(line => JSON.parse(line));
  assert.equal(writes[0].type, 'user');
  assert.equal(writes[0].message.content[0].text, EXPECTED_TEXT);
  assert.equal(writes[1].type, 'control_request');
  assert.equal(writes[1].request.subtype, 'interrupt');
  assert.equal(writes[2].type, 'user');
  // The echo reaches the chat UI like a typed message, so the person sees what the agent got.
  const echoes = socket.sent.map(line => JSON.parse(line.trim())).filter(event => event.agenthub_echo);
  assert.equal(echoes.length, 2);
  assert.equal(echoes[0].message.content[0].text, EXPECTED_TEXT);
});

// ---- The Claude Code mod's queue: /agenthub/mod/inbox and /agenthub/mod/heartbeat ------------

const modHeaders = { Authorization: 'Bearer mod-secret' };

// Timers wait for the test: a priority message's answer waits for the mod's acknowledgement,
// and the harness's default timer would end that wait at once.
function modHarness(environment = {}, harnessOptions = {}) {
  let clock = 1000;
  const timers = [];
  const time = {
    advance(ms) { clock += ms; },
    timers,
    fire() { for (const timer of timers.splice(0)) timer.callback(); }
  };
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token', AGENTHUB_MOD_TOKEN: 'mod-secret', ...environment },
    {}, { now: () => clock, setTimeout(callback, ms) { timers.push({ callback, ms }); return timers.length; }, ...harnessOptions });
  return { harness, time };
}

// The handler reads its body over several ticks; its ack timer is set once the message is queued.
async function queuedFor(time, count = 1) {
  await until(() => time.timers.length >= count, 'no timer was set');
}

// Runs the typing pauses of the terminal path as they come, until the answer is there.
async function settled(time, request) {
  let done = false;
  const answer = request.finally(() => { done = true; });
  await until(() => done, 'the request was not answered', () => time.fire());
  return answer;
}

const modAck = (harness, results) => requestHttp(harness, 'POST', '/agenthub/mod/ack',
  { ...modHeaders, 'Content-Type': 'application/json' }, JSON.stringify({ results }), '127.0.0.1');

test('mod routes exist only with a mod token and answer loopback callers with the right bearer', async () => {
  const without = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' });
  assert.equal((await requestHttp(without, 'GET', '/agenthub/mod/inbox', modHeaders, '', '127.0.0.1')).status, 404);

  const { harness } = modHarness();
  const remote = await requestHttp(harness, 'GET', '/agenthub/mod/inbox', modHeaders, '', '10.0.0.9');
  const wrongToken = await requestHttp(harness, 'GET', '/agenthub/mod/inbox', { Authorization: 'Bearer other' }, '', '127.0.0.1');
  const callbackToken = await requestHttp(harness, 'GET', '/agenthub/mod/inbox', { Authorization: 'Bearer correct-token' }, '', '127.0.0.1');
  const inbox = await requestHttp(harness, 'GET', '/agenthub/mod/inbox', modHeaders, '', '::ffff:127.0.0.1');
  const heartbeat = await requestHttp(harness, 'POST', '/agenthub/mod/heartbeat', modHeaders, '', '::1');
  const heartbeatGet = await requestHttp(harness, 'GET', '/agenthub/mod/heartbeat', modHeaders, '', '127.0.0.1');

  assert.deepEqual([remote.status, wrongToken.status, callbackToken.status, inbox.status, heartbeat.status, heartbeatGet.status],
    [401, 401, 401, 200, 204, 405]);
  assert.deepEqual(JSON.parse(inbox.body), { messages: [] });
});

test('a live mod takes priority messages instead of the terminal, and the inbox hands them over once', async () => {
  const { harness, time } = modHarness();
  await requestHttp(harness, 'POST', '/agenthub/mod/heartbeat', modHeaders, '', '127.0.0.1');

  const pending = requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ interrupt: true }));
  await queuedFor(time);
  const first = await requestHttp(harness, 'GET', '/agenthub/mod/inbox', modHeaders, '', '127.0.0.1');
  const second = await requestHttp(harness, 'GET', '/agenthub/mod/inbox', modHeaders, '', '127.0.0.1');
  const ack = await modAck(harness, [{ id: 'm-1', outcome: 'submitted' }]);
  const queued = await pending;

  assert.deepEqual(JSON.parse(ack.body), { accepted: ['m-1'] });
  assert.deepEqual(JSON.parse(queued.body), { delivered: 'queued-for-mod' });
  assert.deepEqual(harness.terminals[0].writes, []);
  assert.deepEqual(JSON.parse(first.body), { messages: [
    { id: 'm-1', from: 'rev-1', fromTitle: 'Code Reviewer', body: 'Please fix MR 42', priority: true, interrupt: true }
  ] });
  assert.deepEqual(JSON.parse(second.body), { messages: [] });
});

test('a mod that stopped polling loses the queue to the terminal after 15 seconds', async () => {
  const { harness, time } = modHarness();
  await requestHttp(harness, 'GET', '/agenthub/mod/inbox', modHeaders, '', '127.0.0.1');
  time.advance(14_000);
  const pending = requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage());
  await queuedFor(time);
  await requestHttp(harness, 'GET', '/agenthub/mod/inbox', modHeaders, '', '127.0.0.1');
  await modAck(harness, [{ id: 'm-1', outcome: 'appended' }]);
  const fresh = await pending;
  time.advance(15_001);
  const stale = await settled(time, requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ id: 'm-2' })));

  assert.deepEqual(JSON.parse(fresh.body), { delivered: 'queued-for-mod' });
  assert.deepEqual(JSON.parse(stale.body), { delivered: 'pty' });
  assert.deepEqual(harness.terminals[0].writes, [EXPECTED_TEXT, '\r']);
});

test('a live mod takes plain messages in an interactive session only', async () => {
  const interactive = modHarness();
  await requestHttp(interactive.harness, 'POST', '/agenthub/mod/heartbeat', modHeaders, '', '127.0.0.1');
  const autonomous = modHarness({ AGENTHUB_MODE: 'autonomous' });
  await requestHttp(autonomous.harness, 'POST', '/agenthub/mod/heartbeat', modHeaders, '', '127.0.0.1');

  const shown = await requestHttp(interactive.harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ priority: false }));
  const kept = await requestHttp(autonomous.harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ priority: false }));
  const pushing = requestHttp(autonomous.harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ id: 'm-2' }));
  await queuedFor(autonomous.time);
  await requestHttp(autonomous.harness, 'GET', '/agenthub/mod/inbox', modHeaders, '', '127.0.0.1');
  await modAck(autonomous.harness, [{ id: 'm-2', outcome: 'appended' }]);
  const pushed = await pushing;

  assert.deepEqual(JSON.parse(shown.body), { delivered: 'queued-for-mod' });
  assert.deepEqual(JSON.parse(kept.body), { delivered: 'unavailable', reason: 'not_priority' });
  assert.deepEqual(JSON.parse(pushed.body), { delivered: 'queued-for-mod' });
});

// #390: the hub marks a row delivered on the pod's answer. A priority message the mod could not
// put into the running conversation must stay in the inbox instead of vanishing from both.
test('a priority message is answered with what the mod made of it', async () => {
  const { harness, time } = modHarness();
  await requestHttp(harness, 'POST', '/agenthub/mod/heartbeat', modHeaders, '', '127.0.0.1');

  const refused = requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage());
  await queuedFor(time);
  await requestHttp(harness, 'GET', '/agenthub/mod/inbox', modHeaders, '', '127.0.0.1');
  const ack = await modAck(harness, [{ id: 'm-1', outcome: 'failed' }, { id: 'unknown', outcome: 'appended' }]);

  assert.deepEqual(JSON.parse(ack.body), { accepted: ['m-1'] });
  assert.deepEqual(JSON.parse((await refused).body), { delivered: 'unavailable', reason: 'mod_not_injected' });
  assert.deepEqual(time.timers.map(timer => timer.ms), [7000]);
  time.fire();
  assert.deepEqual(harness.terminals[0].writes, []);
});

test('a priority message the mod does not take in time stays in the inbox; one it took is the mod\'s', async () => {
  const { harness, time } = modHarness();
  await requestHttp(harness, 'POST', '/agenthub/mod/heartbeat', modHeaders, '', '127.0.0.1');

  const untaken = requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage());
  await queuedFor(time);
  time.fire();
  const leftover = await requestHttp(harness, 'GET', '/agenthub/mod/inbox', modHeaders, '', '127.0.0.1');

  const taken = requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ id: 'm-2' }));
  await queuedFor(time);
  await requestHttp(harness, 'GET', '/agenthub/mod/inbox', modHeaders, '', '127.0.0.1');
  time.fire();
  const late = await modAck(harness, [{ id: 'm-2', outcome: 'failed' }]);

  assert.deepEqual(JSON.parse((await untaken).body), { delivered: 'unavailable', reason: 'mod_not_polling' });
  assert.deepEqual(JSON.parse(leftover.body), { messages: [] });
  assert.deepEqual(JSON.parse((await taken).body), { delivered: 'queued-for-mod' });
  assert.deepEqual(JSON.parse(late.body), { accepted: [] });
});

test('the ack route checks method, token and body', async () => {
  const { harness } = modHarness();
  const get = await requestHttp(harness, 'GET', '/agenthub/mod/ack', modHeaders, '', '127.0.0.1');
  const remote = await requestHttp(harness, 'POST', '/agenthub/mod/ack', modHeaders, '{"results":[]}', '10.0.0.9');
  const junk = await requestHttp(harness, 'POST', '/agenthub/mod/ack', modHeaders, '{"results":1}', '127.0.0.1');
  const empty = await modAck(harness, []);

  assert.deepEqual([get.status, remote.status, junk.status, empty.status], [405, 401, 400, 200]);
});

// ---- Plain messages as the next turn, for runtimes whose hooks report turns (#173) ------------

const turnHeaders = { 'X-Agent-Token': 'correct-token', 'Content-Type': 'application/json' };
const CALLBACK = 'http://hub.example.com/internal/sessions/s1';

/** A turn-hook runtime with a clock the test moves and a hub inbox the session agent takes from. */
function turnHarness(environment = {}, options = {}) {
  let clock = 50_000;
  const hub = { waiting: [], takes: [] };
  const timers = [];
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token', AGENTHUB_CALLBACK_URL: CALLBACK, ...environment },
    { turnHooks: true, ...options.driver }, {
      now: () => clock,
      setTimeout: options.holdTimers ? (callback => { timers.push(callback); return timers.length; }) : undefined,
      fetchResponse: url => {
        if (!url.startsWith(CALLBACK + '/messages')) return undefined;
        hub.takes.push(url);
        const messages = hub.waiting.splice(0, 4);
        return { ok: true, json: async () => ({ messages }) };
      }
    });
  return {
    harness, hub, advance(ms) { clock += ms; },
    runTimers() { const due = timers.splice(0); for (const callback of due) callback(); }
  };
}
// The screen check renders with xterm, which parses on a timer of its own.
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
async function eventually(condition) {
  for (let i = 0; i < 200 && !condition(); i++) await settle();
}
const turn = (harness, event, address = '127.0.0.1', headers = turnHeaders) =>
  requestHttp(harness, 'POST', '/agenthub/turn', headers, JSON.stringify({ event }), address);
const intervalTick = harness => harness.intervals.find(entry => entry.ms === 1_000).callback();

test('a plain message for a turn-hook runtime waits for the turn instead of being typed or left to agent_inbox', async () => {
  const { harness } = turnHarness();

  const response = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ priority: false }));

  assert.deepEqual(JSON.parse(response.body), { delivered: 'next-turn' });
  // Before the first Stop nothing says the CLI waits at its prompt.
  assert.deepEqual(harness.terminals[0].writes, []);
});

test('runtimes without turn hooks, and autonomous runs, keep plain messages in the inbox', async () => {
  const autonomous = turnHarness({ AGENTHUB_MODE: 'autonomous' }).harness;
  const response = await requestHttp(autonomous, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ priority: false }));
  assert.deepEqual(JSON.parse(response.body), { delivered: 'unavailable', reason: 'not_priority' });

  const plain = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' });
  assert.equal((await turn(plain, 'stop')).status, 404);
});

test('the turn route takes loopback callers with the callback token and known events only', async () => {
  const { harness } = turnHarness();

  const remote = await turn(harness, 'stop', '10.0.0.9');
  const wrongToken = await turn(harness, 'stop', '127.0.0.1', { ...turnHeaders, 'X-Agent-Token': 'nope' });
  const unknown = await turn(harness, 'sleep');
  const get = await requestHttp(harness, 'GET', '/agenthub/turn', turnHeaders, '', '::1');

  assert.deepEqual([remote.status, wrongToken.status, unknown.status, get.status], [401, 401, 400, 405]);
});

test('a Stop answers with the messages waiting in the hub inbox, taken as next_turn', async () => {
  const { harness, hub } = turnHarness();
  hub.waiting.push({ id: 'm-1', from: 'rev-1', fromTitle: 'Code Reviewer', body: 'Please fix MR 42' });

  await turn(harness, 'prompt');
  const stop = await turn(harness, 'stop');
  const again = await turn(harness, 'stop');

  assert.deepEqual(hub.takes, [CALLBACK + '/messages?via=next_turn', CALLBACK + '/messages?via=next_turn']);
  const text = JSON.parse(stop.body).text;
  assert.match(text, /not from your owner/);
  assert.ok(text.endsWith(EXPECTED_TEXT));
  assert.deepEqual(JSON.parse(again.body), {});
  assert.deepEqual(harness.terminals[0].writes, []);
});

test('an idle agent gets the message typed in, with the person\'s keys held until after Enter', async () => {
  const { harness, hub, advance, runTimers } = turnHarness({}, { holdTimers: true });
  const socket = new FakeSocket();
  harness.runtime.webSocketServer.connect(socket, '/');
  await turn(harness, 'prompt');
  await turn(harness, 'stop');
  advance(2_000);

  hub.waiting.push({ id: 'm-1', from: 'rev-1', fromTitle: 'Code Reviewer', body: 'Please fix MR 42' });
  await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ priority: false }));
  await eventually(() => harness.terminals[0].writes.length > 0);
  const writes = harness.terminals[0].writes;
  assert.match(writes[0], /^\x1b\[200~[^\x1b]*Please fix MR 42\x1b\[201~$/);
  // The CLI draws the paste, Enter waits for that — and the person presses a key right then.
  harness.terminals[0].emitData('Please fix MR 42');
  advance(500);
  socket.emit('message', JSON.stringify({ type: 'input', data: 'x' }));
  for (let i = 0; i < 50 && writes.length < 2; i++) { runTimers(); await settle(); }
  assert.deepEqual(writes.slice(1), ['\r']);
  // Until the CLI's prompt hook reports the submit, the key stays held and Enter is not repeated.
  runTimers();
  await settle();
  assert.equal(writes.length, 2);
  await turn(harness, 'prompt');
  runTimers();
  await settle();
  // Enter went out alone; the key still waits one more pause, so the TUI reads Enter by itself.
  assert.equal(writes.length, 2);
  for (let i = 0; i < 50 && writes.length < 3; i++) { runTimers(); await settle(); }
  assert.deepEqual(writes.slice(1), ['\r', 'x']);
});

test('the one-second check delivers once the screen settles, and not while the agent is drawing', async () => {
  const { harness, hub, advance } = turnHarness();
  await turn(harness, 'prompt');
  await turn(harness, 'stop');
  harness.terminals[0].emitData('• Working (1s • esc to interrupt)');
  hub.waiting.push({ id: 'm-1', from: 'rev-1', fromTitle: 'Code Reviewer', body: 'Please fix MR 42' });
  await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ priority: false }));
  await settle();
  assert.deepEqual(harness.terminals[0].writes, []);

  advance(2_000);
  intervalTick(harness);
  await eventually(() => harness.terminals[0].writes.length > 0);
  assert.match(harness.terminals[0].writes[0], /Please fix MR 42\x1b\[201~$/);
});

// #222: with turn hooks, a priority message is pasted and its submit confirmed by the prompt hook.
async function drive(runTimers, condition, rounds = 400) {
  for (let i = 0; i < rounds && !condition(); i++) { runTimers(); await settle(); }
}

test('a priority message to an idle turn-hook agent is pasted and answered once its prompt hook reports it', async () => {
  const { harness, advance, runTimers } = turnHarness({}, { holdTimers: true });
  await turn(harness, 'prompt');
  await turn(harness, 'stop');
  const writes = harness.terminals[0].writes;

  let answer = null;
  const pending = requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage())
    .then(response => { answer = JSON.parse(response.body); });
  await eventually(() => writes.length > 0);
  assert.equal(writes[0], '\x1b[200~' + EXPECTED_TEXT + '\x1b[201~');
  harness.terminals[0].emitData('Please fix MR 42');
  advance(500);
  await drive(runTimers, () => writes.length >= 2);
  assert.deepEqual(writes.slice(1), ['\r']);
  assert.equal(answer, null, 'not answered before the CLI reports the submit');

  await turn(harness, 'prompt');
  await drive(runTimers, () => answer !== null);
  await pending;
  assert.deepEqual(answer, { delivered: 'pty' });
  assert.deepEqual(writes.slice(1), ['\r']);
});

test('a priority message the CLI never submits is pressed once more, then left to the inbox', async () => {
  const { harness, advance, runTimers } = turnHarness({}, { holdTimers: true });
  await turn(harness, 'prompt');
  await turn(harness, 'stop');
  const writes = harness.terminals[0].writes;

  let answer = null;
  const pending = requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ interrupt: true }))
    .then(response => { answer = JSON.parse(response.body); });
  await eventually(() => writes.length > 0);
  assert.equal(writes[0], '\x1b');
  harness.terminals[0].emitData('Please fix MR 42');
  advance(500);
  await drive(runTimers, () => answer !== null);
  await pending;
  assert.deepEqual(answer, { delivered: 'unavailable', reason: 'not_submitted' });
  assert.deepEqual(writes.slice(1), ['\x1b[200~' + EXPECTED_TEXT + '\x1b[201~', '\r', '\r']);
});

test('a priority message during a turn is queued by the CLI: one Enter, no wait for a prompt hook', async () => {
  const { harness, advance, runTimers } = turnHarness({}, { holdTimers: true });
  await turn(harness, 'prompt');
  const writes = harness.terminals[0].writes;

  let answer = null;
  const pending = requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage())
    .then(response => { answer = JSON.parse(response.body); });
  await eventually(() => writes.length > 0);
  harness.terminals[0].emitData('Please fix MR 42');
  advance(500);
  await drive(runTimers, () => answer !== null);
  await pending;
  assert.deepEqual(answer, { delivered: 'pty' });
  assert.deepEqual(writes, ['\x1b[200~' + EXPECTED_TEXT + '\x1b[201~', '\r']);
});

test('retrying a direct push after an acknowledgement was lost does not type or interrupt twice', async () => {
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' }, {}, delayRecorder());
  const push = () => requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ interrupt: true }));
  const first = await push();
  const writes = [...harness.terminals[0].writes];
  assert.ok(writes.includes(EXPECTED_TEXT));
  assert.equal((await push()).body, first.body);
  assert.deepEqual(harness.terminals[0].writes, writes);
});

test('the mod is notified without a body and shares one hub take with the inbox', async () => {
  const { harness, hub } = turnHarness({ AGENTHUB_MOD_TOKEN: 'mod-secret', AGENTHUB_MOD_NEXT_TURN: '1' })
  const post = (headers = modHeaders) => requestHttp(harness, 'POST', '/agenthub/mod/take', headers, '', '127.0.0.1')
  await requestHttp(harness, 'POST', '/agenthub/mod/heartbeat', modHeaders, '', '127.0.0.1')
  const body = fleetMessage({ priority: false })
  hub.waiting.push(JSON.parse(body))
  const answer = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, body)
  assert.equal(JSON.parse(answer.body).delivered, 'next-turn')
  const poll = await requestHttp(harness, 'GET', '/agenthub/mod/inbox', modHeaders, '', '127.0.0.1')
  assert.deepEqual(JSON.parse(poll.body), { hubPending: true, messages: [] })
  assert.equal((await post(messageHeaders)).status, 401)
  assert.equal(hub.takes.length, 0)
  assert.deepEqual(JSON.parse((await post()).body).messages, [JSON.parse(body)])
  assert.deepEqual(JSON.parse((await post()).body).messages, [])
  assert.equal(hub.takes[0], CALLBACK + '/messages?via=next_turn')
});

test('without a live mod the sender sees inbox even though a later poll can recover the row', async () => {
  const { harness, advance, hub } = turnHarness({ AGENTHUB_MOD_TOKEN: 'mod-secret', AGENTHUB_MOD_NEXT_TURN: '1' })
  const push = async () => {
    const response = await requestHttp(harness, 'POST', '/agenthub/messages', messageHeaders, fleetMessage({ priority: false }))
    assert.deepEqual(JSON.parse(response.body), { delivered: 'unavailable', reason: 'not_priority' })
  }
  await push()
  advance(60_000)
  await push()
  assert.equal(hub.takes.length, 0)
  const poll = await requestHttp(harness, 'GET', '/agenthub/mod/inbox', modHeaders, '', '127.0.0.1')
  assert.equal(JSON.parse(poll.body).hubPending, true)
  advance(60_000)
  await push()
});

// Text from a chat after a finished run is typed into the prompt (docs/chat-relay.md).
const chatReply = async world => {
  let answer = null;
  const pending = requestHttp(world.harness, 'POST', '/agenthub/messages', messageHeaders,
    JSON.stringify({ body: 'And now the docs', chatReply: true, priority: true }))
    .then(response => { answer = JSON.parse(response.body); });
  const writes = world.harness.terminals[0].writes;
  const pasted = '\x1b[200~And now the docs\x1b[201~';
  const before = writes.filter(data => data === pasted).length;
  await eventually(() => answer !== null || writes.filter(data => data === pasted).length > before);
  if (answer === null) {
    world.harness.terminals[0].emitData('And now the docs');
    world.advance(500);
    await drive(world.runTimers, () => writes.at(-1) === '\r');
    world.advance(10);
    await turn(world.harness, 'prompt');
    await drive(world.runTimers, () => answer !== null);
  }
  await pending;
  return answer;
};
async function finishedTurn(driver) {
  const world = turnHarness({}, { holdTimers: true, driver });
  const socket = new FakeSocket();
  world.harness.runtime.webSocketServer.connect(socket, '/');
  world.socket = socket;
  world.type = (data, extra) => { world.advance(10); socket.emit('message', JSON.stringify({ type: 'input', data, ...extra })); };
  await turn(world.harness, 'prompt');
  await turn(world.harness, 'stop');
  world.advance(5_000);
  return world;
}

test('a chat reply is not added to what a person left in the prompt (#1210)', async () => {
  const kept = { 'a line break inside': ['first line', '\n'], 'the history': ['\x1b[A'], 'typed text': ['dra'],
    'a paste': ['\x1b[200~one\ntwo\x1b[201~'], 'a completion': ['@READ', '\r'], 'typed and erased': ['x', '\x15'] };
  for (const [name, keys] of Object.entries(kept)) {
    const world = await finishedTurn();
    for (const key of keys) world.type(key);
    const before = [...world.harness.terminals[0].writes];
    assert.deepEqual(await chatReply(world), { delivered: 'unavailable', reason: 'person_typed' }, name);
    assert.deepEqual(world.harness.terminals[0].writes, before, name);

    // The next message frees it, once the CLI sits at its prompt and has nothing queued.
    world.advance(10);
    world.harness.terminals[0].emitData('redrawn');
    world.advance(2_000);
    world.type('next');
    world.type('\r');
    world.advance(10);
    await turn(world.harness, 'prompt');
    await turn(world.harness, 'stop');
    assert.deepEqual(await chatReply(world), { delivered: 'pty' }, name);
  }
});

test('a chat reply arrives at an empty prompt, also after reports the terminal sends by itself (#1210)', async () => {
  const world = await finishedTurn();
  assert.deepEqual(await chatReply(world), { delivered: 'pty' });
  await turn(world.harness, 'stop');
  world.type('\x1b[O');
  world.type('\x1b[I');
  assert.deepEqual(await chatReply(world), { delivered: 'pty' });
});

test('keys that answered a question do not hold the next chat reply (#1210)', async () => {
  const world = await finishedTurn();
  await turn(world.harness, 'prompt');
  await turn(world.harness, 'question');
  world.type('1');
  world.type('\r');
  await turn(world.harness, 'answered');
  await turn(world.harness, 'stop');
  assert.deepEqual(await chatReply(world), { delivered: 'pty' });
});

test('keys pressed while a chat reply is typed hold the next one (#1210)', async () => {
  const world = await finishedTurn();
  const writes = world.harness.terminals[0].writes;
  const first = chatReply(world);
  await eventually(() => writes.length > 0);
  world.type('my next idea');
  assert.deepEqual(await first, { delivered: 'pty' });
  await turn(world.harness, 'stop');
  assert.deepEqual(await chatReply(world), { delivered: 'unavailable', reason: 'person_typed' });
});

// What the page does itself leaves nothing in the prompt and must not hold a reply hours later.
const pageCommand = async (world, text, enter = true) => {
  const sent = world.socket.sent;
  for (const data of ['\x1b[200~' + text + '\x1b[201~', ...(enter ? ['\r'] : [])]) {
    world.advance(10);
    const before = sent.length;
    world.socket.emit('message', JSON.stringify({ type: 'input', data, guard: true }));
    await eventually(() => sent.slice(before).some(frame => frame.includes('"accepted":true')));
  }
};
const COMMANDS = { slashCommands: { cli: 'Fixture 1', builtins: [{ name: 'model', description: 'Pick a model' },
  { name: 'rewind', description: 'Go back', fillsPrompt: true }] } };

test('the page\'s commands and menu buttons do not hold a chat reply (#1210)', async () => {
  const acts = {
    'a command': world => pageCommand(world, '/model'),
    'a command with an argument': world => pageCommand(world, '/model fast'),
    'a command and its menu': async world => { await pageCommand(world, '/model'); world.type('\x1b[B', { menu: true }); world.type('\r', { menu: true }); }
  };
  for (const [name, act] of Object.entries(acts)) {
    const world = await finishedTurn(COMMANDS);
    await act(world);
    world.advance(5_000);
    assert.deepEqual(await chatReply(world), { delivered: 'pty' }, name);

    const draft = await finishedTurn(COMMANDS);
    draft.type('my draft');
    await act(draft);
    assert.deepEqual(await chatReply(draft), { delivered: 'unavailable', reason: 'person_typed' }, name + ' after a draft');
  }
});

test('a command that leaves text in the prompt holds a chat reply (#1210)', async () => {
  const acts = {
    'an unknown command': world => pageCommand(world, '/foo'),
    'a command that fills the prompt': async world => { await pageCommand(world, '/rewind'); world.type('\r', { menu: true }); },
    'a command without its Enter': world => pageCommand(world, '/model', false),
    'a key between the command and its Enter': async world => {
      await pageCommand(world, '/model', false);
      world.type('x');
      world.socket.emit('message', JSON.stringify({ type: 'input', data: '\r', guard: true }));
      await settle();
    },
    'Escape during a turn': async world => {
      await turn(world.harness, 'prompt');
      world.type('\x1b');
      await turn(world.harness, 'stop');
    }
  };
  for (const [name, act] of Object.entries(acts)) {
    const world = await finishedTurn(COMMANDS);
    await act(world);
    assert.deepEqual(await chatReply(world), { delivered: 'unavailable', reason: 'person_typed' }, name);
  }
});

test('a command from the page does not hide what somebody else types at the same moment (#1210)', async () => {
  const cases = { 'before the command': 0, 'between the command and its Enter': 1, 'after its Enter': 2 };
  for (const [name, when] of Object.entries(cases)) {
    const world = await finishedTurn(COMMANDS);
    const other = new FakeSocket();
    world.harness.runtime.webSocketServer.connect(other, '/');
    // No time passes: both can be in the same millisecond.
    const otherTypes = () => other.emit('message', JSON.stringify({ type: 'input', data: 'x' }));
    const page = async data => {
      const before = world.socket.sent.length;
      world.socket.emit('message', JSON.stringify({ type: 'input', data, guard: true }));
      await eventually(() => world.socket.sent.slice(before).some(frame => frame.includes('"accepted":true')));
    };
    if (when === 0) otherTypes();
    await page('\x1b[200~/model\x1b[201~');
    if (when === 1) otherTypes();
    await page('\r');
    if (when === 2) otherTypes();
    assert.deepEqual(await chatReply(world), { delivered: 'unavailable', reason: 'person_typed' }, name);
  }
});

// A CLI reports a submitted prompt late. What was typed after its Enter is a draft all the same.
test('a late prompt report does not free what was typed after the Enter (#1210)', async () => {
  const cases = {
    'a fast typist': [['first', '\r', 'second draft'], 10, false],
    'a message queued during a turn': [['first', '\r', 'second draft'], 5_000, true],
    'text and Enter in one frame, then a letter': [['first\r', 's'], 10, false],
    'two messages, one report': [['first', '\r', 'second', '\r'], 10, false],
    'a line break made with a backslash': [['first', '\r', 'dra\\', '\r'], 10, false],
    'a line break made with Alt': [['first', '\r', 'dra', '\x1b\r'], 10, false],
    'a paste that ends with a line break': [['first', '\r', '\x1b[200~two\r\x1b[201~'], 10, false]
  };
  for (const [name, [keys, later, running]] of Object.entries(cases)) {
    const world = await finishedTurn();
    if (running) await turn(world.harness, 'prompt');
    for (const key of keys) world.socket.emit('message', JSON.stringify({ type: 'input', data: key }));
    world.advance(later);
    if (running) await turn(world.harness, 'stop');
    await turn(world.harness, 'prompt');
    const before = [...world.harness.terminals[0].writes];
    assert.deepEqual(await chatReply(world), { delivered: 'unavailable', reason: 'person_typed' }, name);
    assert.deepEqual(world.harness.terminals[0].writes, before, name);
  }
  // Two queued messages with a report each leave nothing.
  const world = await finishedTurn();
  for (const key of ['first', '\r', 'second', '\r']) world.type(key);
  await turn(world.harness, 'prompt');
  await turn(world.harness, 'stop');
  await turn(world.harness, 'prompt');
  assert.deepEqual(await chatReply(world), { delivered: 'pty' });
});

// How the hub sends a reply to a running session (backend/Services/AgentTerminal.cs): the text, then its Enter.
const hubFrame = async (world, socket, data, guard = true) => {
  const sent = socket.sent.length;
  let answer = null;
  socket.emit('message', JSON.stringify({ type: 'input', data, guard, launch: null }));
  await drive(world.runTimers, () => {
    // The screen shows what was typed.
    const last = world.harness.terminals[0].writes.at(-1);
    if (last && last !== '\r') world.harness.terminals[0].emitData(last);
    world.advance(100);
    const frame = socket.sent.slice(sent).find(line => line.includes('"subtype":"input"'));
    if (frame) answer = JSON.parse(frame);
    return answer !== null;
  });
  return { accepted: answer.accepted, ...(answer.reason ? { reason: answer.reason } : {}) };
};
async function hubReply(world, text, between = () => {}) {
  const socket = new FakeSocket();
  world.harness.runtime.webSocketServer.connect(socket, '/');
  const first = await hubFrame(world, socket, text);
  if (!first.accepted) return first;
  await between(socket);
  return hubFrame(world, socket, '\r');
}
const REFUSED = { accepted: false, reason: 'person_typed' };

test('a reply to a running session is not added to a draft either (#1210)', async () => {
  const world = await finishedTurn();
  const writes = world.harness.terminals[0].writes;
  world.type('my draft');
  const before = [...writes];
  assert.deepEqual(await hubReply(world, 'from the phone'), REFUSED);
  assert.deepEqual(writes, before);

  const between = await finishedTurn();
  assert.deepEqual(await hubReply(between, 'from the phone', () => between.type('x')), REFUSED);
  assert.deepEqual(between.harness.terminals[0].writes, ['x'], 'nothing of the reply stays next to the key');
});

test('a reply whose Enter never comes writes nothing (#1210)', async () => {
  const world = await finishedTurn();
  assert.deepEqual(await hubReply(world, 'from the phone', () => world.advance(6_000)), { accepted: false });
  assert.deepEqual(world.harness.terminals[0].writes, []);
});

test('whole texts sent one after the other in one turn all arrive (#1210)', async () => {
  const ways = { chat: (world, text) => hubReply(world, text), page: (world, text) => pageCommand(world, text).then(() => ({ accepted: true })) };
  for (const order of [['chat', 'chat'], ['page', 'chat'], ['page', 'page', 'chat', 'chat']]) {
    for (const running of [false, true]) {
      const world = await finishedTurn();
      if (running) await turn(world.harness, 'prompt');
      for (const [index, way] of order.entries())
        assert.deepEqual(await ways[way](world, 'message ' + index), { accepted: true }, order.join() + ' ' + index);
      assert.equal(world.harness.terminals[0].writes.filter(data => data === '\r').length, order.length);
    }
  }
});

test('a text that can stay in the prompt after its Enter holds until the CLI reports it (#1210)', async () => {
  for (const text of ['look at @READ', '/foo']) {
    const world = await finishedTurn();
    assert.deepEqual(await hubReply(world, text), { accepted: true });
    assert.deepEqual(await hubReply(world, 'next'), REFUSED, text);
    await turn(world.harness, 'prompt');
    assert.deepEqual(await hubReply(world, 'next'), { accepted: true }, text);
  }
});

test('the answer to an open question is typed although there is a draft (#1210)', async () => {
  const world = await finishedTurn();
  await turn(world.harness, 'prompt');
  world.type('my draft');
  await turn(world.harness, 'question');
  const socket = new FakeSocket();
  world.harness.runtime.webSocketServer.connect(socket, '/');
  assert.deepEqual(await hubFrame(world, socket, '1', 1), { accepted: true });
  assert.equal(world.harness.terminals[0].writes.at(-1), '1');
});

test('a stop in the page holds: a CLI puts the stopped message back into its prompt (#1210)', async () => {
  const world = await finishedTurn();
  await pageCommand(world, 'do it');
  await turn(world.harness, 'prompt');
  world.socket.emit('message', JSON.stringify({ type: 'interrupt', stop: true }));
  await turn(world.harness, 'stop');
  assert.deepEqual(await hubReply(world, 'from the phone'), REFUSED);
});

test('an answer is not typed while the CLI leaves the keys to the prompt (#1210)', async () => {
  const { questionWaitsForPrompt } = require('../../claude/driver');
  for (const line of ['  Send or clear your message to answer · ctrl+s to stash', '  You can answer in a moment']) {
    const world = await finishedTurn({ terminalApprovals: () => false, questionWaitsForPrompt });
    await turn(world.harness, 'prompt');
    await turn(world.harness, 'question');
    const socket = new FakeSocket();
    world.harness.runtime.webSocketServer.connect(socket, '/');
    world.harness.terminals[0].emitData('\x1b[2J\x1b[HWhich colour?\r\n  1. Red\r\n' + line);
    assert.deepEqual(await hubFrame(world, socket, 'Green', 1), REFUSED);
    assert.deepEqual(world.harness.terminals[0].writes, []);
    world.harness.terminals[0].emitData('\x1b[2J\x1b[HWhich colour?\r\n  1. Red\r\n  Enter to select');
    assert.deepEqual(await hubFrame(world, socket, 'Green', 1), { accepted: true });
  }
});

test('the wheel and the pointer do not hold a reply, a click does (#1210)', async () => {
  const cases = { 'the wheel': ['\x1b[<64;10;5M', '\x1b[<65;10;5M\x1b[<65;10;5M'], 'the pointer': ['\x1b[<35;10;5M', '\x1b[<51;11;5M'],
    'the wheel in the older form': ['\x1b[M`*%', '\x1b[MC*%'] };
  for (const [name, reports] of Object.entries(cases)) {
    const world = await finishedTurn();
    for (const report of reports) world.type(report);
    assert.deepEqual(world.harness.terminals[0].writes, reports, 'the CLI still gets them');
    assert.deepEqual(await hubReply(world, 'from the phone'), { accepted: true }, name);
  }
  for (const report of ['\x1b[<0;10;5M', '\x1b[<0;10;5m', '\x1b[<32;10;5M', '\x1b[M *%', '\x1b[<35;10;5Mx', '\x1b[<64;10;5M\x1b[<0;10;5M']) {
    const world = await finishedTurn();
    world.type(report);
    assert.deepEqual(await hubReply(world, 'from the phone'), REFUSED, JSON.stringify(report));
  }
});
