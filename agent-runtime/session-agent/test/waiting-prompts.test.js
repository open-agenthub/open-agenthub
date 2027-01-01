'use strict';

// Rows as Claude Code 2.1.358 writes them (tests/ReminderTurnProof: busyanswer, busytwo, busymixed, busytask, busyagent).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promptText, promptKey, waitingTexts, waitingPrompts } = require('../../common/waiting-prompts');

const queue = (operation, content) => ({ type: 'queue-operation', operation, ...(content === undefined ? {} : { content }) });
const user = (content, extra) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const task = '<task-notification>\n<task-id>b1</task-id>\n</task-notification>';
const waiting = (...rows) => waitingTexts(rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)));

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
  // Twice the same, one of them running.
  assert.deepEqual(waiting(queue('enqueue', 'ok'), queue('enqueue', 'ok'), queue('dequeue'), user('ok')), ['ok']);
});

test('only a person\'s prompts count, and the one that runs is found by its text, not by its place', () => {
  assert.deepEqual(waiting(queue('enqueue', task)), []);
  assert.deepEqual(waiting(queue('enqueue', task), queue('enqueue', 'a'), queue('dequeue'), user(task)), ['a']);
  assert.deepEqual(waiting(queue('enqueue', task), queue('enqueue', 'a'), queue('dequeue'), user('a')), []);
  // A message of another agent is queued without its text.
  assert.deepEqual(waiting(queue('enqueue'), queue('enqueue', 'a'), queue('dequeue'), user('The plugin sent a message')), ['a']);
  // The prompt of a subagent is not this conversation's.
  assert.deepEqual(waiting(queue('enqueue', 'a'), user('a', { isSidechain: true })), ['a']);
});

test('what is not clear counts as nothing waiting', () => {
  assert.deepEqual(waiting(queue('enqueue', 'a'), queue('brand-new')), []);
  assert.deepEqual(waiting(queue('enqueue', 'a'), '{"type":"queue-operation","oper'), ['a']);
  const env = { HOME: os.tmpdir(), AGENTHUB_CALLBACK_TOKEN: 'callback-token' };
  assert.deepEqual(waitingPrompts({ transcript_path: path.join(os.tmpdir(), 'missing.jsonl') }, env), []);
  assert.deepEqual(waitingPrompts({}, env), []);
});

test('the report names at most ten prompts, and only with the session\'s token', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'waiting-'));
  try {
    const transcript_path = path.join(home, 't.jsonl');
    fs.writeFileSync(transcript_path, Array.from({ length: 12 }, (_, i) => JSON.stringify(queue('enqueue', 'message ' + i))).join('\n'));
    const keys = waitingPrompts({ transcript_path }, { HOME: home, AGENTHUB_CALLBACK_TOKEN: 'callback-token' });
    assert.deepEqual(keys, Array.from({ length: 10 }, (_, i) => promptKey('message ' + (i + 2), 'callback-token')));
    assert.deepEqual(waitingPrompts({ transcript_path }, { HOME: home }), []);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
