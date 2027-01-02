'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { openDialog } = require('../../common/input-guard');
const { createHarness, requestHttp, FakeSocket } = require('./common-server-harness');

const APPROVAL = ['Do you want to proceed?', '❯ 1. Yes', '  2. Yes, and always allow', '  3. No', 'Esc to cancel'];

test('a dialog of the CLI is told from a list the person wrote', () => {
  assert.ok(openDialog(APPROVAL));
  assert.ok(openDialog(['Choose a theme', '❯ Dark', '  Light', 'Enter to select · Esc to cancel']));
  assert.equal(openDialog(['Esc to cancel', '❯ ']), null);
  assert.ok(openDialog(['Trust this folder?', '› 1. Yes', '  2. No']));
  // Not even by quoting its options.
  assert.ok(openDialog(APPROVAL, '1. Yes 2. Yes, and always allow 3. No'));
  const list = ['❯ 1. Fix the upload', '  2. Add a test'];
  assert.equal(openDialog(['────', ...list, '────', '  ? for shortcuts'], '1. Fix the upload\n2. Add a test'), null);
  // The person's last message above the empty box.
  assert.equal(openDialog([...list, '', '● Done.', '────', '❯ ', '────']), null);
  assert.equal(openDialog(['❯ ', '  ? for shortcuts']), null);
});

const headers = { 'X-Agent-Token': 'guard-token', 'Content-Type': 'application/json' };
async function agent(driver = {}, options = {}) {
  const h = createHarness({ AGENTHUB_MODEL_LAUNCH: 'launch-a', AGENTHUB_CALLBACK_TOKEN: 'guard-token', AGENTHUB_CALLBACK_URL: 'https://example.com' }, driver, options);
  const socket = new FakeSocket();
  h.runtime.webSocketServer.connect(socket, '/');
  const draw = rows => h.terminals[0].emitData('\x1b[2J\x1b[H' + rows.join('\r\n'));
  const answers = () => socket.sent.map(data => { try { return JSON.parse(data); } catch { return null; } }).filter(frame => frame?.subtype === 'input').map(frame => frame.accepted);
  // Guarded input is answered with a frame once it is written or refused. Until then the next thing must not be
  // drawn: the guard reads the screen as it is when its turn comes, and rightly refuses at a dialog drawn by then.
  const input = async (data, guard, launch) => {
    const before = answers().length;
    socket.emit('message', JSON.stringify({ type: 'input', data, launch, ...(guard !== undefined && { guard }) }));
    if (guard === undefined) return;
    for (const end = Date.now() + 10_000; answers().length === before;) {
      assert.ok(Date.now() < end, 'no answer to ' + JSON.stringify(data));
      await new Promise(setImmediate);
    }
  };
  const turn = (event, extra = {}) => requestHttp(h, 'POST', '/agenthub/turn', headers, JSON.stringify({ event, ...extra }), '127.0.0.1');
  return { h, draw, answers, input, turn, writes: h.terminals[0].writes };
}

test('guarded input is written at the prompt and never into a dialog', async () => {
  const { draw, answers, input, writes } = await agent();
  draw(['❯ ']);
  await input('later', true);
  // Drawn between the text and its Enter, and in no hook.
  draw(APPROVAL);
  await input('\r', true);
  assert.deepEqual(writes, ['later']);
  await input('no', true);
  await input('no', 'yes');
  assert.deepEqual([writes, answers()], [['later'], [true, false, false, false]]);
  // The person's own keys, as from an older page, answer the dialog and get no frame.
  await input('3');
  assert.deepEqual([writes, answers().length], [['later', '3'], 4]);
});

test('each write of a shared answer belongs to its launch and dialog', async () => {
  const { answers, input, turn, writes } = await agent({ turnHooks: true });
  await turn('prompt');
  await turn('question', { questions: [{ question: 'Which?' }] });
  await input('Blue', 1, 'launch-b');
  await input('Red', 1, 'launch-a');
  await input('\r', 1, 'launch-b');
  await turn('answered');
  await turn('question', { questions: [{ question: 'Which?' }] });
  await input('\r', 1, 'launch-a');
  assert.deepEqual([writes, answers()], [['Red'], [false, true, false, false]]);
});

test('an answer goes into the question it was meant for', async () => {
  const { draw, answers, input, turn, writes } = await agent({ turnHooks: true, terminalApprovals: require('../../claude/driver').terminalApprovals });
  const questions = [{ question: 'Which?', options: [{ label: 'Red' }, { label: 'Green' }] }];
  await turn('prompt');
  await turn('question', { questions });
  await input('Blue', true);
  await input('Blue', 1);
  await turn('answered');
  await input('\r', 1);
  await turn('question', { questions });
  await input('Blue', 1);
  await input('Red', 2);
  draw(APPROVAL);
  await input('\r', 2);
  assert.deepEqual([writes, answers()], [['Blue', 'Red'], [false, true, false, false, true, false]]);
});

test('a peer message is not typed into a dialog, whichever way it takes', async () => {
  for (const driver of [{}, { turnHooks: true }]) {
    let onPause = () => {};
    const { draw, h, writes } = await agent(driver, { setTimeout(callback, ms) { onPause(ms); setImmediate(callback); return 1; } });
    const send = async (id, interrupt = false) => JSON.parse((await requestHttp(h, 'POST', '/agenthub/messages', headers,
      JSON.stringify({ id, from: null, body: 'later', priority: true, interrupt }))).body);
    draw(APPROVAL);
    assert.deepEqual(await send('m-1'), { delivered: 'unavailable', reason: 'dialog_open' });
    assert.deepEqual(await send('interrupt', true), { delivered: 'unavailable', reason: 'dialog_open' });
    assert.deepEqual(writes, []);
    draw(['❯ ']);
    onPause = ms => { if (ms === 300) draw(APPROVAL); };
    assert.deepEqual(await send('m-2'), { delivered: 'unavailable', reason: 'not_submitted' });
    assert.equal(writes.length, 1);
    assert.ok(!writes.includes('\r'));
  }
});

// An older hub sends a reply as it came. The page sends no launch, and its keys are a person's.
test('of a reply from a chat only the text is typed, and a person keeps every key', async () => {
  const { answers, input, writes } = await agent();
  const every = Array.from({ length: 160 }, (_, code) => String.fromCharCode(code)).join('');
  await input('a' + every + 'b', true, 'launch-a');
  await input('\r', true, 'launch-a');
  await input('\x1b[200~a' + every + 'b\x1b[201~', true, 'launch-a');
  const text = every.replace(/[\x0b-\x0d\x85]/g, '\n').replace(/[\x00-\x08\x0e-\x1f\x7f-\x9f]/g, '');
  assert.deepEqual(writes.splice(0), ['a' + text.replace('\t', ' ') + 'b', '\r', '\x1b[200~a' + text + 'b\x1b[201~']);
  await input('a' + every, true);
  await input(every);
  assert.deepEqual([writes, answers()], [['a' + every, every], [true, true, true, true]]);
});

test('a CLI that reads plain keys one by one gets a reply as one paste, and a number as a key', async () => {
  const { input, turn, writes } = await agent({ turnHooks: true, pastesReplies: true });
  for (const data of ['Great! go', '\r', '\x1b[200~Great! go\x1b[201~', '\r']) await input(data, true, 'launch-a');
  await input('mine', true);
  await turn('prompt');
  await turn('question', { questions: [{ question: 'Which?' }] });
  await input('2', 1, 'launch-a');
  assert.deepEqual(writes, ['\x1b[200~Great! go\x1b[201~', '\r', '\x1b[200~Great! go\x1b[201~', '\r', 'mine', '2']);
});
