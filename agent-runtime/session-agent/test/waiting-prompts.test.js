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

test('only what started in this turn is reported as started', () => {
  const file = '/workspace/report.pdf', answer = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } };
  // Typed again after its first turn.
  assert.deepEqual(read(user(file), answer, user('web'), queue('enqueue')), { waiting: ['/'], started: [] });
  // Twice in one turn, and a third one waits.
  assert.deepEqual(read(user('web'), answer, user(file), user(file), queue('enqueue')), { waiting: ['/'], started: [file, file] });
  // Taken into the turn after the agent had written something.
  assert.deepEqual(read(user(file), answer, queue('enqueue'), queue('enqueue', 'ok'), queue('remove', 'ok'), { type: 'attachment', attachment: { type: 'queued_command', prompt: 'ok' } }), { waiting: ['/'], started: [file] });
});

test('any sequence of prompts and turns reads as what waits and what has started', () => {
  const texts = ['ok', 'And the tests?', '/files/a.png what?', '/files/b.pdf', '/compact', task];
  const hidden = text => text.startsWith('/');
  for (let seed = 1; seed <= 3000; seed++) {
    let state = seed;
    const random = n => { state = (state * 48271) % 2147483647; return state % n; };
    const rows = [], log = [];
    let waiting = [], turn = [];
    const begin = prompts => { for (const text of prompts) { rows.push(user(text)); turn.push(text); } };
    for (let step = 0; step < 16; step++) {
      const what = random(5);
      if (what < 3) {
        const text = texts[random(texts.length)];
        log.push((turn.length ? 'waits: ' : 'starts: ') + text);
        if (!turn.length) begin([text]);
        else { rows.push(hidden(text) ? queue('enqueue') : queue('enqueue', text)); waiting.push(text); }
      } else if (what === 3 && turn.length) {
        // Claude takes some of what waits into the turn, a person's prompt before the end of a command. A prompt that
        // the queue has no text for is not taken in (measured), it starts a turn of its own.
        rows.push({ type: 'assistant', message: { role: 'assistant', content: [] } });
        const joins = waiting.filter(text => !hidden(text) && text !== task);
        log.push('taken in: ' + joins.length);
        for (const text of joins) rows.push(queue('remove', text));
        for (const text of joins) rows.push({ type: 'attachment', attachment: { type: 'queued_command', prompt: text } });
        waiting = waiting.filter(text => !joins.includes(text));
        turn.push(...joins);
      } else if (what === 4 && turn.length) {
        rows.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
        log.push('end');
        const expected = { waiting: waiting.filter(text => text !== task).map(text => hidden(text) ? '/' : text), started: turn.filter(hidden) };
        const actual = read(...rows);
        actual.waiting.sort(); expected.waiting.sort();
        assert.deepEqual(actual, expected, 'seed ' + seed + '\n' + log.join('\n'));
        // What waits runs as the next turn, the end of a command after the people's prompts.
        const next = [...waiting.filter(text => text !== task), ...waiting.filter(text => text === task)];
        for (const _ of next) rows.push(queue('dequeue'));
        waiting = []; turn = [];
        begin(next);
      }
    }
  }
});

test('what is not clear counts as nothing waiting', () => {
  assert.deepEqual(waiting(queue('enqueue', 'a'), queue('brand-new')), []);
  assert.deepEqual(waiting(queue('enqueue', 'a'), '{"type":"queue-operation","oper'), ['a']);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'waiting-'));
  const env = { HOME: empty, AGENTHUB_CALLBACK_TOKEN: 'callback-token' };
  assert.deepEqual(promptReport({ transcript_path: path.join(empty, 'missing.jsonl') }, env), {});
  fs.rmSync(empty, { recursive: true });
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
    const rows = [user('web'), queue('enqueue'), queue('dequeue'), user('/w/a.png what?'), queue('enqueue')];
    fs.writeFileSync(transcript_path, rows.map(row => JSON.stringify(row)).join('\n'));
    assert.deepEqual(promptReport({ transcript_path }, { HOME: home, AGENTHUB_CALLBACK_TOKEN: 'callback-token' }),
      { waiting: ['/'], started: [promptKey('/w/a.png what?', 'callback-token')] });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
