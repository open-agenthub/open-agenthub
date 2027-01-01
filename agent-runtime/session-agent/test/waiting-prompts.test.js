'use strict';

// Rows as Claude Code 2.1.358 writes them (tests/ReminderTurnProof: busyanswer, busytwo, busymixed, busytask, busyagent).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promptText, promptKey, readPrompts, promptReport } = require('../../common/waiting-prompts');

const queue = (operation, content) => ({ type: 'queue-operation', operation, ...(content === undefined ? {} : { content }) });
const user = (content, extra) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const task = '<task-notification>\n<task-id>b1</task-id>\n</task-notification>';
const read = (...rows) => readPrompts(rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)));
const waiting = (...rows) => read(...rows).waiting;

test('a prompt has the same key as in the hub', () => {
  const cases = require('./fixtures/prompt-keys.json');
  for (const { prompt, text, key } of cases) assert.deepEqual([promptText(prompt), promptKey(prompt, 'callback-token')], [text, key], JSON.stringify(prompt));
});

test('a prompt waits from the moment it is queued until the CLI takes it', () => {
  assert.deepEqual(waiting(user('work')), []);
  assert.deepEqual(waiting(user('work'), queue('enqueue', 'And the tests?')), ['And the tests?']);
  assert.deepEqual(waiting(queue('enqueue', 'And the tests?'), queue('dequeue')), []);
  assert.deepEqual(waiting(queue('enqueue', 'a'), queue('enqueue', 'b')), ['a', 'b']);
  assert.deepEqual(waiting(queue('enqueue', 'a'), queue('enqueue', 'b'), queue('dequeue'), queue('dequeue'), user('a'), user('b')), []);
  // Taken into the running turn.
  assert.deepEqual(waiting(queue('enqueue', 'a'), queue('enqueue', 'b'), queue('remove', 'b'), { type: 'attachment', attachment: { type: 'queued_command', prompt: 'b' } }), ['a']);
  // Two rows for one prompt, in either order of two prompts with the same text; one of them typed in the web.
  const joined = prompt => ({ type: 'attachment', attachment: { type: 'queued_command', prompt } });
  assert.deepEqual(waiting(queue('enqueue', 'ok'), queue('enqueue', 'ok'), queue('remove', 'ok'), joined('ok')), ['ok']);
  assert.deepEqual(waiting(queue('enqueue', 'ok'), queue('enqueue', 'ok'), queue('remove', 'ok'), queue('remove', 'ok'), joined('ok'), joined('ok')), []);
  assert.deepEqual(waiting(queue('enqueue', task), queue('enqueue', 'ok'), queue('enqueue', 'ok'), queue('dequeue'), user(task), queue('remove', 'ok'), joined('ok')), ['ok']);
  // Twice the same, one of them running.
  assert.deepEqual(waiting(queue('enqueue', 'ok'), queue('enqueue', 'ok'), queue('dequeue'), user('ok')), ['ok']);
});

test('only a person\'s prompts count, and the one that runs is found by its text, not by its place', () => {
  assert.deepEqual(waiting(queue('enqueue', task)), []);
  assert.deepEqual(waiting(queue('enqueue', task), queue('enqueue', 'a'), queue('dequeue'), user(task)), ['a']);
  assert.deepEqual(waiting(queue('enqueue', task), queue('enqueue', 'a'), queue('dequeue'), user('a')), []);
  // A message of another agent is queued without its text.
  assert.deepEqual(waiting(queue('enqueue'), queue('enqueue', 'a'), queue('dequeue'), user('The plugin sent a message', { origin: { kind: 'plugin' } })), ['a']);
  // The prompt of a subagent is not this conversation's.
  assert.deepEqual(waiting(queue('enqueue', 'a'), user('a', { isSidechain: true })), ['a']);
});

test('a message with a file waits without its text, and is known by it once it has started', () => {
  const file = '/workspace/.agenthub/files/a/photo.png';
  assert.deepEqual(read(queue('enqueue')), { waiting: ['/'], started: [] });
  assert.deepEqual(read(queue('enqueue'), queue('dequeue'), user(file + ' what is this?')), { waiting: [], started: [file + ' what is this?'] });
  // A picture alone: the queue has its number, and a row after the prompt has its file.
  const picture = [{ type: 'text', text: '[Image #1]' }, { type: 'image', source: {} }];
  assert.deepEqual(read(queue('enqueue', '[Image #1]')), { waiting: ['/'], started: [] });
  assert.deepEqual(read(queue('enqueue', '[Image #1]'), queue('dequeue'), user(picture), user([{ type: 'text', text: `[Image: source: ${file}]` }], { isMeta: true })),
    { waiting: [], started: [file] });
  // One runs, the other waits; and a command typed in the web waits behind it.
  assert.deepEqual(read(queue('enqueue'), queue('enqueue'), queue('dequeue'), user(file)), { waiting: ['/'], started: [file] });
  assert.deepEqual(read(user(file), queue('enqueue', '/compact')), { waiting: ['/'], started: [file] });
});

test('what is not clear counts as nothing waiting', () => {
  assert.deepEqual(waiting(queue('enqueue', 'a'), queue('brand-new')), []);
  assert.deepEqual(waiting(queue('enqueue', 'a'), '{"type":"queue-operation","oper'), ['a']);
  const env = { HOME: os.tmpdir(), AGENTHUB_CALLBACK_TOKEN: 'callback-token' };
  assert.deepEqual(promptReport({ transcript_path: path.join(os.tmpdir(), 'missing.jsonl') }, env), {});
  assert.deepEqual(promptReport({}, env), {});
});

test('the report names at most ten prompts, and only with the session\'s token', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'waiting-'));
  try {
    const transcript_path = path.join(home, 't.jsonl');
    fs.writeFileSync(transcript_path, Array.from({ length: 12 }, (_, i) => JSON.stringify(queue('enqueue', 'message ' + i))).join('\n'));
    const { waiting: keys, started } = promptReport({ transcript_path }, { HOME: home, AGENTHUB_CALLBACK_TOKEN: 'callback-token' });
    assert.deepEqual(keys, Array.from({ length: 10 }, (_, i) => promptKey('message ' + (i + 2), 'callback-token')));
    assert.equal(started, undefined);
    assert.deepEqual(promptReport({ transcript_path }, { HOME: home }), {});
    // A file waits, another one is running.
    const rows = [queue('enqueue'), queue('dequeue'), user('/w/a.png what?'), queue('enqueue')];
    fs.writeFileSync(transcript_path, rows.map(row => JSON.stringify(row)).join('\n'));
    assert.deepEqual(promptReport({ transcript_path }, { HOME: home, AGENTHUB_CALLBACK_TOKEN: 'callback-token' }),
      { waiting: ['/'], started: [promptKey('/w/a.png what?', 'callback-token')] });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
