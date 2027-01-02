'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { createHarness, requestHttp, FakeSocket } = require('./common-server-harness');
const headers = { 'X-Agent-Token': 'activity-token', 'Content-Type': 'application/json' };
const subscribe = socket => socket.emit('message', JSON.stringify({ type: 'subscribe', channel: 'activity', details: true }));
const frames = socket => socket.sent.map(data => { try { return JSON.parse(data); } catch { return null; } }).filter(f => f?.subtype === 'activity');
const turn = (h, event) => requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event }), '127.0.0.1');
test('hooks beside open questions learn what is on the screen, and the page that the hub is still asked', async () => {
  let time = 1000;
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token' },
    { turnHooks: true, terminalApprovals: require('../../claude/driver').terminalApprovals }, { now: () => time });
  const viewer = new FakeSocket();
  h.runtime.webSocketServer.connect(viewer, '/');
  await turn(h, 'prompt');
  subscribe(viewer);
  const watch = async body => JSON.parse((await requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event: 'approval-watch', ...body }), '127.0.0.1')).body);
  const check = h.intervals.find(i => i.ms === 300).callback;
  const draw = async rows => { h.terminals[0].emitData('\x1b[2J\x1b[H' + rows); await new Promise(resolve => setTimeout(resolve, 20)); check(); };
  const away = () => frames(viewer).at(-1).hubAway;
  const dialog = 'Do you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\nEsc to cancel';

  // Parallel calls: their hooks start together, and their questions come one after another.
  const [first, second] = [await watch({ waiting: true }), await watch({ waiting: true })];
  assert.equal(first.screen, true);
  assert.notEqual(first.watch, second.watch);
  await turn(h, 'permission');
  await draw(dialog);
  for (const { watch: number } of [first, second]) {
    const { current, open } = await watch({ watch: number });
    assert.deepEqual({ current, open }, { current: true, open: true });
  }
  assert.equal(away(), true);
  await watch({ watch: first.watch, waiting: false });
  assert.equal(away(), true, 'the other one still asks');
  await watch({ watch: second.watch, waiting: false });
  assert.equal(away(), undefined);
  await draw('working');
  assert.equal((await watch({ watch: first.watch })).open, false);

  // A hook that was killed says nothing more. What it said last does not hold for ever.
  const killed = await watch({ waiting: true });
  await draw(dialog);
  assert.equal(away(), true);
  time += 151_000;
  await watch({ watch: first.watch, waiting: false });
  assert.equal(away(), undefined);

  await turn(h, 'stop');
  assert.equal((await watch({ watch: killed.watch })).current, false);
});

test('terminal approvals follow the screen across parallel calls, redraws and hidden dialogs', async () => {
  const calls = [];
  let online = false;
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token', AGENTHUB_CALLBACK_URL: 'https://example.com' },
    { turnHooks: true, terminalApprovals: require('../../claude/driver').terminalApprovals }, { fetchResponse(url, options) {
      if (!url.endsWith('/terminal-approval')) return;
      calls.push(JSON.parse(options.body));
      return { ok: online };
    } });
  const viewer = new FakeSocket();
  h.runtime.webSocketServer.connect(viewer, '/');
  await turn(h, 'prompt');
  const ask = () => requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({
    event: 'permission', approval: { tool: 'Bash', detail: 'private' }
  }), '127.0.0.1');
  subscribe(viewer);
  const check = h.intervals.find(i => i.ms === 300).callback;
  const draw = async (rows = '') => {
    h.terminals[0].emitData('\x1b[2J\x1b[H' + rows);
    await new Promise(resolve => setTimeout(resolve, 20));
    check();
  };
  const dialog = 'Do you want to proceed?\r\n❯ 1. Yes\r\n  2. Yes, always\r\n  3. Auto mode\r\n  4. No\r\nEsc to cancel';
  await ask();
  check(); check();
  assert.equal(calls.length, 0);
  await draw(dialog);
  const first = calls[0];
  assert.deepEqual(first, { waitId: first.waitId, open: true });
  const renew = h.intervals.filter(i => i.ms === 10000).at(-1);
  online = true;
  await renew.callback();
  assert.deepEqual(calls.at(-1), first);
  await ask();
  for (const data of ['2', '4', '\x1b[Z']) {
    viewer.emit('message', JSON.stringify({ type: 'input', data }));
    check();
  }
  await draw();
  await draw(dialog.replace('proceed', 'continue'));
  assert.deepEqual(calls, [first, first]);
  online = false;
  await draw('Transcript');
  check();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.at(-1), { ...first, open: false });
  online = true;
  await renew.callback();
  assert.deepEqual(calls.at(-1), { ...first, open: false });
  await draw(dialog);
  const second = calls.at(-1);
  assert.equal(second.open, true);
  assert.notEqual(first.waitId, second.waitId);
  await draw('Done');
  check();
  assert.deepEqual(calls.at(-1), { ...second, open: false });
  await turn(h, 'question');
  await draw('Delete it?\r\n❯ 1. Yes, delete it\r\n  2. No, keep it\r\nEsc to cancel');
  assert.equal(frames(viewer).at(-1).reason, 'answer');
  assert.equal(calls.at(-1).open, false);
  await turn(h, 'answered');
  check();
  assert.equal(calls.at(-1).open, false);
  await ask();
  await turn(h, 'stop');
  await draw(dialog);
  assert.equal(calls.at(-1).open, false);
});

test('activity is opt-in, follows hooks, and is never mixed into legacy replay', async () => {
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token' }, { turnHooks: true });
  const legacy = new FakeSocket(), viewer = new FakeSocket();
  h.runtime.webSocketServer.connect(legacy, '/'); h.runtime.webSocketServer.connect(viewer, '/');
  subscribe(viewer);
  assert.equal(frames(viewer).at(-1).state, 'unknown');
  await turn(h, 'prompt'); assert.equal(frames(viewer).at(-1).state, 'working');
  await turn(h, 'permission'); assert.equal(frames(viewer).at(-1).state, 'waiting');
  viewer.emit('message', JSON.stringify({ type: 'input', data: '\r' }));
  assert.equal(frames(viewer).at(-1).state, 'working');
  await turn(h, 'stop'); assert.equal(frames(viewer).at(-1).state, 'idle');
  assert.deepEqual(frames(legacy), []);
  h.terminals[0].emitData('result text');
  const reconnected = new FakeSocket(); h.runtime.webSocketServer.connect(reconnected, '/'); subscribe(reconnected);
  assert.equal(frames(reconnected).at(-1).state, 'idle');
  assert.equal(frames(reconnected).length, 1);
  const before = viewer.sent.length; viewer.emit('close'); await turn(h, 'prompt');
  assert.equal(viewer.sent.length, before);
});
test('a runtime without hooks reports recent output and then expires it', () => {
  let clock = 10000;
  const h = createHarness({}, {}, { now: () => clock });
  const viewer = new FakeSocket(); h.runtime.webSocketServer.connect(viewer, '/'); subscribe(viewer);
  h.terminals[0].emitData('working output');
  h.intervals.find(i => i.ms === 500).callback();
  assert.equal(frames(viewer).at(-1).state, 'working');
  assert.equal(frames(viewer).at(-1).source, 'output');
  clock += 2000; h.intervals.find(i => i.ms === 500).callback();
  assert.equal(frames(viewer).at(-1).state, 'idle');
});

test('interrupts and failed plugin turns clear presentation without enabling a fleet continuation', async () => {
  let takes = 0;
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token' }, { turnHooks: true }, { fetchResponse: url => {
    if (!url.includes('/messages')) return undefined;
    takes++; return { ok: true, json: async () => ({ messages: [] }) };
  } });
  const viewer = new FakeSocket(); h.runtime.webSocketServer.connect(viewer, '/'); subscribe(viewer);
  await turn(h, 'prompt');
  viewer.emit('message', JSON.stringify({ type: 'input', data: '\x1b' }));
  assert.equal(frames(viewer).at(-1).state, 'working');
  viewer.emit('message', JSON.stringify({ type: 'input', data: '\x03' }));
  assert.equal(frames(viewer).at(-1).state, 'working');
  await turn(h, 'idle');
  assert.equal(frames(viewer).at(-1).state, 'idle');
  h.terminals[0].emitData('prompt redraw'); h.intervals.find(i => i.ms === 500).callback();
  assert.equal(frames(viewer).at(-1).state, 'idle');
  await turn(h, 'prompt'); assert.equal(frames(viewer).at(-1).state, 'working');
  await turn(h, 'idle'); assert.equal(frames(viewer).at(-1).state, 'idle');
  assert.equal(takes, 0);
});

test('verified provider interruption keys clear presentation only, also in a permission or question dialog', async () => {
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token' }, {
    turnHooks: true, isTurnInterrupt: data => data === '\x1b'
  });
  const socket = new FakeSocket(); h.runtime.webSocketServer.connect(socket, '/'); subscribe(socket);
  await turn(h, 'prompt');
  socket.emit('message', JSON.stringify({ type: 'input', data: '\x1b' }));
  assert.equal(frames(socket).at(-1).state, 'idle');
  await turn(h, 'prompt');
  assert.equal(frames(socket).at(-1).state, 'working');
  // Claude Code 2.1.287 ends the turn on Escape in either dialog without running a hook (#252);
  // kept waiting, the Workspace asked for an approval at an idle prompt.
  await turn(h, 'permission');
  assert.deepEqual(frames(socket).at(-1), { type: 'agenthub', subtype: 'activity', state: 'waiting', source: 'hooks', ready: true, guard: 0, reason: 'approval' });
  socket.emit('message', JSON.stringify({ type: 'input', data: '\x1b' }));
  assert.equal(frames(socket).at(-1).state, 'idle');
  await turn(h, 'prompt');
  await turn(h, 'question');
  assert.deepEqual(frames(socket).at(-1), { type: 'agenthub', subtype: 'activity', state: 'waiting', source: 'hooks', ready: true, guard: 1, reason: 'answer' });
  socket.emit('message', JSON.stringify({ type: 'input', data: '\x1b' }));
  assert.equal(frames(socket).at(-1).state, 'idle');
});

test('a question waits for its answer hook, not the first Enter, and the answer resumes the turn', async () => {
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token' }, { turnHooks: true });
  const socket = new FakeSocket(); h.runtime.webSocketServer.connect(socket, '/'); subscribe(socket);
  await turn(h, 'prompt');
  await turn(h, 'question');
  assert.equal(frames(socket).at(-1).reason, 'answer');
  // Claude Code moves to its next question or ticks a multi-select entry with Enter (#343).
  socket.emit('message', JSON.stringify({ type: 'input', data: '\r' }));
  assert.equal(frames(socket).at(-1).reason, 'answer');
  await turn(h, 'answered');
  assert.deepEqual(frames(socket).at(-1), { type: 'agenthub', subtype: 'activity', state: 'working', source: 'hooks', ready: true, guard: 1 });
});

test('the questions an open question tool asks go out with the waiting state, bounded and masked (#343)', async () => {
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token', AGENTHUB_SECRET_ENV: 'RIG_TOKEN', RIG_TOKEN: 'sekrit-value-1234' }, { turnHooks: true });
  const socket = new FakeSocket(); h.runtime.webSocketServer.connect(socket, '/'); subscribe(socket);
  const long = 'Why? '.repeat(2000);
  const questions = [{ header: 'Mode', question: 'Use sekrit-value-1234 or not?', multiSelect: true, options: [{ label: 'Yes', description: 'go' }, { label: '', description: 'no label' }, 'bogus'] },
    { question: long, options: [] }, { question: '   ' }, ...Array.from({ length: 10 }, (_, i) => ({ question: 'Q' + i, options: [] }))];
  await turn(h, 'prompt');
  await requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event: 'question', questions }), '127.0.0.1');
  const frame = frames(socket).at(-1);
  assert.equal(frame.reason, 'answer');
  assert.equal(frame.questions.length, 8);
  assert.deepEqual(frame.questions[0], { header: 'Mode', question: frame.questions[0].question, multiSelect: true, options: [{ label: 'Yes', description: 'go' }] });
  assert.doesNotMatch(frame.questions[0].question, /sekrit-value-1234/);
  assert.equal(frame.questions[1].question.length, 4000);
  assert.equal(frame.questions[2].question, 'Q0');
  // A permission dialog carries none, and the answer clears them.
  await turn(h, 'answered');
  assert.equal(frames(socket).at(-1).questions, undefined);
  await requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event: 'permission', questions }), '127.0.0.1');
  assert.equal(frames(socket).at(-1).questions, undefined);
});

test('a prompt clears the previous hub question before the native hook returns', async () => {
  const callbacks = [];
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token', AGENTHUB_CALLBACK_URL: 'https://example.com/internal/sessions/s1' },
    { turnHooks: true }, { fetchResponse: (url, options) => {
      if (url.endsWith('/turn-started')) callbacks.push({ url, token: options.headers['X-Agent-Token'] });
      return undefined;
    } });
  await turn(h, 'prompt');
  await turn(h, 'permission');
  await turn(h, 'stop');
  assert.deepEqual(callbacks, [{ url: 'https://example.com/internal/sessions/s1/turn-started', token: 'activity-token' }]);
});

test('persistence control status is replayed only to subscribed viewers', () => {
  const h = createHarness();
  const legacy = new FakeSocket(), viewer = new FakeSocket();
  h.runtime.webSocketServer.connect(legacy, '/');
  h.runtime.webSocketServer.connect(viewer, '/');
  subscribe(viewer);
  const status = socket => socket.sent.map(data => { try { return JSON.parse(data); } catch { return null; } }).filter(frame => frame?.subtype === 'persistence');
  assert.deepEqual(status(legacy), []);
  assert.deepEqual(status(viewer), [{ type: 'agenthub', subtype: 'persistence', withheld: false }]);
});

// An idle Claude fires no hook before someone types, so its state stays 'unknown' while the CLI
// already reads input; `ready` is what the Workspace ends its starting state on (#306).
test('the activity answer says the CLI is running before its first hook, and not once it is gone', () => {
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token' }, { turnHooks: true });
  const viewer = new FakeSocket(); h.runtime.webSocketServer.connect(viewer, '/'); subscribe(viewer);
  assert.deepEqual(frames(viewer).at(-1), { type: 'agenthub', subtype: 'activity', state: 'unknown', source: 'hooks', ready: true, guard: 0 });
  h.terminals[0].emitExit({ exitCode: 0 });
  h.intervals.find(i => i.ms === 500).callback();
  assert.equal(frames(viewer).at(-1).ready, false);
});

// A CLI that drops keys typed before it has drawn names its input box; until this attempt's
// output shows it, the CLI is not ready even though it runs.
test('a driver with an input-box screen is ready only once that box is drawn', async () => {
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token' }, {
    turnHooks: true, inputReadyScreen: rows => rows.some(row => row.trim() === '> ask here')
  });
  const viewer = new FakeSocket(); h.runtime.webSocketServer.connect(viewer, '/'); subscribe(viewer);
  assert.equal(frames(viewer).at(-1).ready, false);
  h.terminals[0].emitData('loading…\r\n');
  for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(frames(viewer).at(-1).ready, false);
  h.terminals[0].emitData('> ask here\r\n');
  for (let i = 0; i < 50 && frames(viewer).at(-1).ready !== true; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(frames(viewer).at(-1), { type: 'agenthub', subtype: 'activity', state: 'unknown', source: 'hooks', ready: true, guard: 0 });
});

test('a question tool sets the hub question with its text and clears it once answered or cancelled (#343)', async () => {
  const calls = [];
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token', AGENTHUB_CALLBACK_URL: 'https://example.com/internal/sessions/s1' },
    { turnHooks: true, isTurnInterrupt: data => data === '\x1b' }, { fetchResponse: (url, options) => {
      if (/\/(notify|turn-started)$/.test(url)) calls.push({ path: url.replace('https://example.com/internal/sessions/s1', ''), body: options.body ? JSON.parse(options.body) : null });
      return undefined;
    } });
  const socket = new FakeSocket(); h.runtime.webSocketServer.connect(socket, '/'); subscribe(socket);
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  await turn(h, 'prompt');
  await requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event: 'question', questions: [
    { header: 'Mode', question: 'Which way?', options: [{ label: 'Fast', description: 'at once' }, { label: 'Safe' }] }] }), '127.0.0.1');
  await turn(h, 'answered');
  // Nothing open: a later stop or permission sends no clear of its own.
  await turn(h, 'stop');
  await turn(h, 'prompt');
  await turn(h, 'question');
  socket.emit('message', JSON.stringify({ type: 'input', data: '\x1b' }));
  await settle();
  assert.deepEqual(calls, [
    { path: '/turn-started', body: null },
    { path: '/notify', body: { event: 'question', singleReply: true, questionNumber: 1, message: 'Mode: Which way?\n1. Fast — at once\n2. Safe' } },
    { path: '/turn-started', body: null },
    { path: '/turn-started', body: null },
    { path: '/notify', body: { event: 'question', singleReply: false, questionNumber: 2, message: 'The agent is asking a question.' } },
    { path: '/turn-started', body: null }
  ]);
});

test('long questions reach the hub whole and the Workspace shortened', async () => {
  const sent = [];
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token', AGENTHUB_CALLBACK_URL: 'https://example.com/internal/sessions/s1',
    AGENTHUB_SECRET_ENV: 'RIG_TOKEN', RIG_TOKEN: 'sekrit-value-1234' }, { turnHooks: true }, { fetchResponse: (url, options) => {
    if (url.endsWith('/notify')) sent.push(JSON.parse(options.body).message);
    return undefined;
  } });
  const socket = new FakeSocket(); h.runtime.webSocketServer.connect(socket, '/'); subscribe(socket);
  for (let at = 3980; at <= 4002; at += 2) {
    const question = 'x'.repeat(at) + 'sekrit-value-1234' + 'y'.repeat(9000) + '?';
    const { detailsOf } = await import('../../common/fleet-turn-hook.mjs');
    const { questions } = detailsOf('question', { tool_input: { questions: [{ question, options: [{ label: 'Yes' }] }] } });
    await turn(h, 'prompt');
    await requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event: 'question', questions }), '127.0.0.1');
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(sent.at(-1).length > 12_000, true);
    const shown = frames(socket).at(-1).questions[0].question;
    assert.equal(shown.length, 4000);
    for (const text of [sent.at(-1), shown]) assert.doesNotMatch(text, /sek/);
  }
  // More than a report may hold: a sentence instead of no question at all.
  const { wholeQuestions } = require('../../common/agent-questions');
  const [huge] = wholeQuestions([{ question: 'x'.repeat(300_000), options: [{ label: 'Yes' }] }]);
  assert.match(huge.question, /too long/);
  assert.equal(huge.options[0].label, 'Yes');
});

test('an open question dialog goes to the hub as its own state, with a one-line masked title (#361)', async () => {
  const calls = [];
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token', AGENTHUB_CALLBACK_URL: 'https://example.com/internal/sessions/s1',
    AGENTHUB_SECRET_ENV: 'RIG_TOKEN', RIG_TOKEN: 'sekrit-value-1234', AGENTHUB_RESUME: '1' },
    { turnHooks: true, isTurnInterrupt: data => data === '\x1b', isMissingResume: () => true }, { fetchResponse: (url, options) => {
      if (url.endsWith('/question-state')) calls.push(JSON.parse(options.body));
      return undefined;
    } });
  const socket = new FakeSocket(); h.runtime.webSocketServer.connect(socket, '/'); subscribe(socket);
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const ask = questions => requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event: 'question', questions }), '127.0.0.1');
  await settle();
  // The agent's start clears whatever a previous session agent left open.
  assert.deepEqual(calls.splice(0), [{ open: false }]);

  await turn(h, 'prompt');
  await ask([{ header: 'Mode', question: 'Use  sekrit-value-1234\nor ' + 'x'.repeat(400) + '?', options: [{ label: 'Yes' }, { label: 'No' }] },
    { question: 'Second?', options: [] }]);
  // A permission dialog is not a question; the same question reported twice is one report.
  await ask([{ header: 'Mode', question: 'Use  sekrit-value-1234\nor ' + 'x'.repeat(400) + '?', options: [{ label: 'Yes' }, { label: 'No' }] }]);
  await turn(h, 'answered');
  await turn(h, 'permission');
  await turn(h, 'stop');
  await turn(h, 'prompt');
  await settle();
  const [opened, ...rest] = calls.splice(0);
  assert.equal(opened.open, true);
  // The hub shortens it.
  assert.match(opened.title, /^Use \S+ or x{400}\?$/);
  assert.doesNotMatch(opened.title, /sekrit-value-1234/);
  assert.deepEqual(rest, [{ open: false }]);

  // Cancelled with the interruption key; a question without text is still an open dialog.
  await ask([]);
  socket.emit('message', JSON.stringify({ type: 'input', data: '\x1b' }));
  // A CLI that goes away takes its dialog with it.
  await ask([{ question: 'Again\u001b[2J\u0007?', options: [] }]);
  h.terminals[0].emitExit({ exitCode: 1, signal: 0 });
  await settle();
  assert.deepEqual(calls.splice(0), [{ open: true, title: '' }, { open: false }, { open: true, title: 'Again [2J ?' }, { open: false }]);
});

test('Stop uses the driver override only during a live turn and ignores late clicks', async () => {
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token' }, {
    turnHooks: true, stopKeys: ['\x03'], isTurnInterrupt: data => data === '\x03'
  });
  const socket = new FakeSocket();
  h.runtime.webSocketServer.connect(socket, '/');
  const stop = () => socket.emit('message', JSON.stringify({ type: 'interrupt', stop: true }));
  stop();
  await turn(h, 'prompt');
  await turn(h, 'permission');
  stop();
  stop();
  await turn(h, 'idle');
  stop();
  assert.deepEqual(h.terminals[0].writes, ['\x03']);
  socket.emit('message', JSON.stringify({ type: 'interrupt' }));
  assert.deepEqual(h.terminals[0].writes, ['\x03', '\x1b']);
});

test('the tool call behind an approval goes out while it waits, bounded and masked (#835)', async () => {
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token', AGENTHUB_SECRET_ENV: 'RIG_TOKEN', RIG_TOKEN: 'sekrit-value-1234' }, { turnHooks: true });
  const socket = new FakeSocket(); h.runtime.webSocketServer.connect(socket, '/'); subscribe(socket);
  const post = body => requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify(body), '127.0.0.1');
  await post({ event: 'prompt' });

  await post({ event: 'approval', approval: { id: 'req-1', tool: 'Bash', description: 'Deploy', detail: 'deploy sekrit-value-1234', more: [{ name: 'body', value: 'a\nsekrit-value-1234\nb' }], complete: true } });
  let frame = frames(socket).at(-1);
  assert.equal(frame.state, 'working', 'a request at the hub does not change the turn');
  assert.equal(frame.approvals.length, 1);
  assert.equal(frame.approvals[0].id, 'req-1');
  assert.equal(frame.approvals[0].complete, true);
  assert.match(frame.approvals[0].more[0].value, /^a\n.*\nb$/);
  assert.doesNotMatch(JSON.stringify(frame), /sekrit-value-1234/);

  await post({ event: 'permission', approval: { tool: 'Bash', description: 'List', detail: 'x'.repeat(30_000), other: 1, complete: true } });
  frame = frames(socket).at(-1);
  assert.equal(frame.reason, 'approval');
  assert.deepEqual(Object.keys(frame.approval), ['tool', 'description', 'detail', 'truncated']);
  assert.equal(frame.approval.detail.length, 20_000);

  // Answered in the terminal: the dialog's call goes, and with the turn's end the hub's too.
  socket.emit('message', JSON.stringify({ type: 'input', data: '\r' }));
  assert.equal(frames(socket).at(-1).approval, undefined);
  await post({ event: 'stop' });
  assert.equal(frames(socket).at(-1).approvals, undefined);
});

test('a call is relayed with every value, or without the word that it is complete', () => {
  const { approvalOf, normalizeApproval } = require('../../common/agent-approvals');
  assert.deepEqual(approvalOf({ tool_name: 'Bash', tool_input: { command: 'ls', description: 'List' } }),
    { tool: 'Bash', description: 'List', detail: 'ls', complete: true });
  assert.deepEqual(approvalOf({ tool_name: 'mcp__web__request', tool_input: { method: 'DELETE', url: 'https://example.com/1', body: { a: 1 }, note: 'x\ny' } }),
    { tool: 'mcp__web__request', description: '', detail: 'https://example.com/1',
      more: [{ name: 'method', value: 'DELETE' }, { name: 'body', value: '{\n  "a": 1\n}' }, { name: 'note', value: 'x\ny' }], complete: true });
  // An Edit's path is not what it changes.
  assert.deepEqual(approvalOf({ tool_name: 'Edit', tool_input: { file_path: '/a', old_string: 'b', new_string: '' } }).more,
    [{ name: 'old_string', value: 'b' }, { name: 'new_string', value: '' }]);
  // Without a main value, all of them; a description that is no text or too long is one of them.
  assert.deepEqual(approvalOf({ tool_name: 'T', tool_input: { description: { a: 1 }, id: 4 } }).more.map(entry => entry.name), ['description', 'id']);
  assert.ok(approvalOf({ tool_name: 'T', tool_input: { description: 'd'.repeat(1500) } }).more[0].value.length === 1500);

  for (const input of [{ command: 'x'.repeat(20_001) }, { command: 'ls', body: 'x'.repeat(20_000) }, Object.fromEntries(Array.from({ length: 70 }, (_, i) => ['k' + i, i]))]) {
    const approval = normalizeApproval(approvalOf({ tool_name: 'T', tool_input: input }));
    assert.equal(approval.truncated, true);
    assert.equal(approval.complete, undefined);
    assert.ok(JSON.stringify(approval).length < 25_000);
  }
  assert.equal(normalizeApproval({ tool: 'T', detail: 'ls', complete: true, more: [{ name: 'a' }] }).complete, undefined);
  assert.deepEqual(approvalOf({ tool_name: 'T', tool_input: { command: 'ls', '': 'x', b: '' } }),
    { tool: 'T', description: '', detail: 'ls', more: [{ name: '', value: 'x' }, { name: 'b', value: '' }], complete: true });
  // No object: its content is not shown, and nothing says otherwise.
  for (const tool_input of ['ls', 1, null, undefined]) assert.equal(approvalOf({ tool_name: 'T', tool_input }).complete, undefined);
  // What a pod from an older image sends.
  assert.equal(normalizeApproval({ tool: 'T', detail: 'https://example.com' }).complete, undefined);
});

// Review of #837: the conversation cuts the raw input at 2,000 characters, so even short fields can
// lie beyond what a viewer reads there.
test('long approvals are shortened by the session agent, not by the hook', () => {
  const { approvalOf, normalizeApproval } = require('../../common/agent-approvals');
  const value = 'sekrit-value-1234';
  const mask = text => text.split(value).join('[secret:RIG_TOKEN]');
  const around = (limit, at) => 'x'.repeat(at) + value + 'y'.repeat(limit);
  for (let back = 0; back <= value.length; back++) {
    for (const input of [{ command: around(20_000, 20_000 - back) }, { command: 'ls', description: around(1000, 1000 - back) },
      { command: 'ls', body: around(20_000, 20_000 - 2 - 4 - back) }, { command: 'ls', [around(200, 200 - back)]: 'v' }]) {
      const shown = JSON.stringify(normalizeApproval(approvalOf({ tool_name: 'Bash', tool_input: input }), mask));
      assert.doesNotMatch(shown, /sek/);
      assert.ok(shown.length < 25_000);
      // A description that is too long is also listed with the other values, whole.
      assert.equal(/"complete":true/.test(shown), 'description' in input);
    }
  }
  // More than one report may hold: the person still sees that there is a call, and that something is left out.
  const huge = approvalOf({ tool_name: 'Write', tool_input: { file_path: '/a', content: 'x'.repeat(300_000) } });
  assert.ok(JSON.stringify(huge).length < 200 * 1024);
  assert.equal(huge.detail, '/a');
  assert.match(huge.more[0].value, /too long/);
  assert.deepEqual([huge.truncated, huge.complete], [true, undefined]);
  const fields = Object.fromEntries(Array.from({ length: 64 }, (_, i) => ['字'.repeat(990) + i, '字'.repeat(1000)]));
  for (const [input, detail] of [[fields, /too long/], [{ command: 'ls', ...fields }, /^ls$/]]) {
    const many = approvalOf({ tool_name: 'T', tool_input: input });
    assert.ok(Buffer.byteLength(JSON.stringify(many)) < 200 * 1024);
    assert.deepEqual([many.tool, many.truncated, many.more, many.complete], ['T', true, undefined, undefined]);
    assert.match(many.detail, detail);
  }
});

test('a read-only viewer gets no approval details, whenever they join (#835)', async () => {
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token' }, { turnHooks: true });
  const join = options => { const socket = new FakeSocket(); h.runtime.webSocketServer.connect(socket, '/');
    socket.emit('message', JSON.stringify({ type: 'subscribe', channel: 'activity', ...options })); return socket; };
  const post = body => requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify(body), '127.0.0.1');
  const { approvalOf } = require('../../common/agent-approvals');
  const approval = approvalOf({ tool_name: 'Bash', tool_input: { padding: 'x'.repeat(2500), description: 'BEYOND-1', command: 'echo BEYOND-2' } });
  assert.ok(approval.detail.length < 100);
  const writer = join({ details: true }), viewer = join({ readonly: true }), legacy = join();
  await turn(h, 'prompt');
  await post({ event: 'approval', approval: { ...approval, id: 'req-1' } });
  await post({ event: 'permission', approval });
  const late = join({ readonly: true }), lateLegacy = join(), both = join({ details: true, readonly: true });
  assert.equal(frames(writer).at(-1).approval.detail, 'echo BEYOND-2');
  assert.equal(frames(writer).at(-1).approvals.length, 1);
  for (const socket of [viewer, late, legacy, lateLegacy, both]) {
    assert.equal(frames(socket).at(-1).reason, 'approval');
    assert.doesNotMatch(JSON.stringify(frames(socket)), /BEYOND|req-1/);
  }
});

test('autonomous runs log permission retries without accepting interactive turns', async t => {
  const h = createHarness({ AGENTHUB_MODE: 'autonomous', AGENTHUB_CALLBACK_TOKEN: 'activity-token' }, { turnHooks: true });
  const log = t.mock.method(console, 'log', () => {});
  const report = (curlExit, waiting) => requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({
    event: 'permission-retry', waiting, seconds: 5, curlExit
  }), '127.0.0.1');
  assert.equal((await report(28, true)).status, 200);
  assert.equal((await report('private', false)).status, 200);
  assert.deepEqual(log.mock.calls.map(c => c.arguments[0]).filter(s => s.startsWith('[agent] Permission retry')), [
    '[agent] Permission retry started after 5s (curl exit 28)', '[agent] Permission retry ended after 5s'
  ]);
  assert.equal((await turn(h, 'prompt')).status, 404);
});

test('only one single-select question can finish with one chat reply', async () => {
  const calls = [];
  const h = createHarness({ AGENTHUB_MODEL_LAUNCH: 'launch-a', AGENTHUB_CALLBACK_TOKEN: 'activity-token', AGENTHUB_CALLBACK_URL: 'https://example.com/internal/sessions/s1' },
    { turnHooks: true }, { fetchResponse: (url, options) => {
      if (url.endsWith('/notify')) calls.push([options.headers['X-Agent-Launch'], JSON.parse(options.body)]);
    } });
  const first = { question: 'Colour?', options: [{ label: 'Red' }, { label: 'Blue' }] };
  for (const questions of [[first], [first, { question: 'Size?' }], [{ ...first, multiSelect: true }],
    [{ ...first, multiple: true }], [{ question: 'Any notes?' }]]) {
    await requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event: 'question', questions }), '127.0.0.1');
    await turn(h, 'answered');
  }
  assert.deepEqual(calls.map(([, body]) => body.singleReply), [true, false, false, false, true]);
  assert.deepEqual(calls.map(([launch, body]) => [launch, body.questionNumber]),
    [1, 2, 3, 4, 5].map(number => ['launch-a', number]));
});

test('the request of a hook that is gone is taken back at the hub, and only that one (#1095)', async t => {
  const { spawn } = require('node:child_process');
  const calls = [];
  const h = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'activity-token', AGENTHUB_MODE: 'autonomous' }, {}, { fetchResponse(url) {
    if (url.includes('/expire')) { calls.push(url.split('/permission/')[1]); return { ok: calls.length > 1, status: calls.length > 1 ? 200 : 503 }; }
  } });
  const hooks = [spawn('sleep', ['60']), spawn('sleep', ['60'])];
  t.after(() => hooks.forEach(hook => hook.kill('SIGKILL')));
  await Promise.all(hooks.map(hook => new Promise(done => hook.once('spawn', done))));
  const tell = async body => (await requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event: 'approval-request', ...body }), '127.0.0.1')).status;
  assert.equal(await tell({ id: 'main', pid: hooks[0].pid }), 200);
  assert.equal(await tell({ id: 'background', pid: hooks[1].pid }), 200);
  assert.equal(await tell({ id: '../x', pid: hooks[1].pid }), 400);
  const look = h.intervals.filter(i => i.ms === 2000).at(-1).callback;
  await look();
  assert.deepEqual(calls, []);
  hooks[0].kill('SIGKILL');
  await new Promise(done => hooks[0].once('exit', done));
  for (let i = 0; i < 3; i++) await look();
  assert.deepEqual(calls, Array(2).fill('main/expire?interrupted=true'));
});
