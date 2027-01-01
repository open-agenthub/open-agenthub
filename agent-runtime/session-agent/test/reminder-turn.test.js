'use strict';

// The end of the turn the skill reminder causes (#1090). Row shapes as Claude Code 2.1.358 and
// Codex 0.180.0 write them; tests/ReminderTurnProof runs the real CLIs.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const reminderTurn = require('../../common/reminder-turn');

const { REMINDER } = reminderTurn;
const R = 'THE REAL ANSWER';
const N = 'Nothing new for the library.';

const claude = {
  stop: { hook_event_name: 'Stop', session_id: 'c1', prompt_id: 'p1' },
  answer: (text, extra) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, ...extra }),
  reminder: { type: 'user', isMeta: true, message: { role: 'user', content: 'Stop hook feedback:\n' + REMINDER } },
  tool: [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } },
    // An opened skill, and the rows the CLI writes for itself.
    { type: 'user', isMeta: true, sourceToolUseID: 't', message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill' }] } },
    { type: 'attachment', attachment: { type: 'command_permissions', allowedTools: [] } },
    { type: 'system', subtype: 'stop_hook_summary' }, { type: 'last-prompt' }, { type: 'queue-operation', operation: 'enqueue' }
  ],
  inputs: {
    'a prompt taken into the turn': { type: 'attachment', attachment: { type: 'queued_command', prompt: 'And the tests?' } },
    'a priority message of another agent': { type: 'attachment', attachment: { type: 'plugin_note', content: ['FLEET'] } },
    'another hook that continued the turn': { type: 'user', isMeta: true, message: { role: 'user', content: 'Stop hook feedback:\nFLEET' } },
    'a prompt row': { type: 'user', message: { role: 'user', content: 'And the tests?' } },
    'an attachment nobody knows': { type: 'attachment', attachment: { type: 'brand_new_input' } },
    'a system row nobody knows': { type: 'system', subtype: 'brand_new_input' },
    'a row nobody knows': { type: 'brand-new-input' }
  }
};
const message = (role, ...texts) => ({ type: 'response_item', payload: { type: 'message', role,
  content: texts.map(text => ({ type: role === 'assistant' ? 'output_text' : 'input_text', text })) } });
const codex = {
  stop: { hook_event_name: 'Stop', session_id: 'x1', turn_id: 't1' },
  answer: text => message('assistant', text),
  reminder: message('user', `<hook_prompt hook_run_id="stop:8:/x">${REMINDER}</hook_prompt>`),
  tool: [
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{}' } },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'ok' } },
    { type: 'event_msg', payload: { type: 'item_completed' } }, { type: 'turn_context' }, message('developer', 'context')
  ],
  inputs: {
    'a steered prompt': message('user', 'And the tests?'),
    'another hook that continued the turn': message('user', '<hook_prompt hook_run_id="stop:9:/x">FLEET</hook_prompt>'),
    'an item nobody knows': { type: 'response_item', payload: { type: 'brand_new_input' } },
    'a role nobody knows': message('brand_new_role', 'And the tests?'),
    'a row nobody knows': { type: 'brand_new_input' }
  }
};

function world(cli, { answer = R } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'reminder-turn-'));
  test.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, TMPDIR: path.join(home, 'tmp') };
  fs.mkdirSync(env.TMPDIR);
  const transcript = path.join(home, 'transcript.jsonl');
  const write = (...rows) => fs.appendFileSync(transcript, rows.map(row => JSON.stringify(row) + '\n').join(''));
  write(cli.answer(answer));
  const payload = { ...cli.stop, transcript_path: transcript, stop_hook_active: false, last_assistant_message: answer };
  const end = text => ({ ...payload, stop_hook_active: true, last_assistant_message: text });
  const notes = () => fs.readdirSync(env.TMPDIR).map(name => path.join(env.TMPDIR, name));
  return { env, home, transcript, write, payload, end, notes, ask: () => reminderTurn.remember(payload, answer, env) };
}

for (const [name, cli] of Object.entries({ claude, codex })) {
  test(`${name}: a turn that only answered the reminder is the reminder's, also with tools and several texts`, () => {
    const w = world(cli);
    w.ask();
    w.write(cli.reminder, cli.answer(N));
    assert.equal(reminderTurn.isReminderTurn(w.end(N), w.env), true);
    w.write(...cli.tool, cli.answer('Saved it as release-runbook.'));
    assert.equal(reminderTurn.isReminderTurn(w.end('Saved it as release-runbook.'), w.env), true);
    assert.deepEqual(reminderTurn.idleMessage(w.payload, null, w.env), { message: R });
    assert.equal(reminderTurn.runSummary(w.env), R);
  });

  for (const [what, row] of Object.entries(cli.inputs)) {
    test(`${name}: ${what} makes it a turn like any other, before or after the reply to the reminder`, () => {
      for (const rows of [[cli.reminder, row], [row, cli.reminder], [cli.reminder, cli.answer(N), row]]) {
        const w = world(cli);
        w.ask();
        w.write(...rows, cli.answer('The tests pass.'));
        assert.equal(reminderTurn.isReminderTurn(w.end('The tests pass.'), w.env), false);
        assert.deepEqual(reminderTurn.idleMessage(w.payload, null, w.env), { message: 'The tests pass.', earlier: R });
        assert.equal(reminderTurn.runSummary(w.env), null);
      }
    });
  }

  test(`${name}: a written question is sent, whatever closes it`, () => {
    for (const text of ['Shall I save it?', '保存しますか？', '**Shall I save it?**', 'He asked "why?"', 'Save it (as a skill?)']) {
      const w = world(cli);
      w.ask();
      w.write(cli.reminder, cli.answer(text));
      assert.equal(reminderTurn.isReminderTurn(w.end(text), w.env), false, text);
      assert.deepEqual(reminderTurn.idleMessage(w.payload, null, w.env), { message: text, earlier: R });
    }
  });

  test(`${name}: every doubt ends in "send"`, () => {
    const ended = prepare => { const w = world(cli); w.ask(); w.write(cli.reminder, cli.answer(N)); return reminderTurn.isReminderTurn(prepare(w) || w.end(N), w.env); };
    assert.equal(ended(() => null), true, 'the undisturbed case');
    assert.equal(ended(w => { fs.rmSync(w.notes()[0]); }), false, 'no note: the hook died before it was written');
    assert.equal(ended(w => { fs.writeFileSync(w.notes()[0], '{"conversation":"c'); }), false, 'half a note');
    assert.equal(ended(w => { fs.rmSync(w.transcript); }), false, 'no transcript');
    assert.equal(ended(w => { fs.truncateSync(w.transcript, 5); }), false, 'a transcript shorter than before');
    assert.equal(ended(w => { fs.appendFileSync(w.transcript, '{"type":'); }), false, 'a half-written row');
    assert.equal(ended(w => w.end('An answer the transcript does not hold yet.')), false, 'a transcript that lags behind');
    const other = { session_id: 'after-clear', prompt_id: 'after-resume', turn_id: 'after-resume' };
    assert.equal(ended(w => ({ ...w.end(N), session_id: other.session_id })), false, 'another conversation (/clear, account switch)');
    assert.equal(ended(w => ({ ...w.end(N), ...('prompt_id' in w.payload ? { prompt_id: other.prompt_id } : { turn_id: other.turn_id }) })),
      false, 'another turn of the conversation (resume, model switch)');
  });

  test(`${name}: an old note never speaks for a later turn, and the next prompt removes it`, () => {
    const w = world(cli);
    w.ask();
    w.write(cli.reminder, cli.answer(N));
    const key = 'prompt_id' in cli.stop ? 'prompt_id' : 'turn_id';
    for (const later of [{ [key]: 'later' }, { session_id: 'cleared' }]) {
      assert.equal(reminderTurn.idleMessage({ ...w.payload, ...later }, null, w.env), null);
    }
    reminderTurn.promptSubmitted(w.payload, w.env);
    assert.equal(w.notes().length, 1, 'a prompt typed into the running turn keeps it');
    reminderTurn.promptSubmitted({ ...w.payload, [key]: 'later' }, w.env);
    assert.deepEqual(w.notes(), []);
  });
}

test('claude: a failed model call in the reminder\'s turn is reported with the answer before it', () => {
  const w = world(claude);
  w.ask();
  w.write(claude.reminder, claude.answer('API Error: 400', { isApiErrorMessage: true }));
  assert.deepEqual(reminderTurn.idleMessage(w.payload, null, w.env), { message: 'API Error: 400', earlier: R });
  assert.equal(reminderTurn.runSummary(w.env), null);
});

test('claude: an interrupted reminder leaves the answer', () => {
  const w = world(claude);
  w.ask();
  w.write(claude.reminder, { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
  assert.deepEqual(reminderTurn.idleMessage(w.payload, null, w.env), { message: R });
});

test('long answers leave the pod whole, and one no chat could carry as a sentence', () => {
  const long = 'x'.repeat(40_000) + '\nAll 12 services are up.';
  for (const [answer, sent] of [[long, long], ['y'.repeat(256 * 1024 + 1), 'The answer is too long for chat. Read it in the session.']]) {
    const w = world(claude, { answer });
    w.ask();
    w.write(claude.reminder, claude.answer(N));
    assert.equal(reminderTurn.runSummary(w.env), sent);
    assert.deepEqual(reminderTurn.idleMessage(w.payload, null, w.env), { message: sent });
  }
});

for (const [name, cli] of Object.entries({ claude, codex })) test(`${name}: an answer after other input is not replaced, also when the reminder itself is not recognised`, () => {
  const w = world(cli);
  w.ask();
  const prompt = Object.values(cli.inputs).at(0);
  w.write(prompt, cli.answer('All tests passed.'));
  assert.deepEqual(reminderTurn.idleMessage(w.payload, null, w.env), { message: 'All tests passed.', earlier: R });
  assert.equal(reminderTurn.isReminderTurn(w.end('All tests passed.'), w.env), false);
  const unknown = world(cli);
  unknown.ask();
  unknown.write(cli.answer('A text nobody asked for in this transcript.'));
  assert.deepEqual(reminderTurn.idleMessage(unknown.payload, 'A text nobody asked for in this transcript.', unknown.env),
    { message: 'A text nobody asked for in this transcript.', earlier: R }, 'beside it, not instead');
  fs.rmSync(unknown.transcript);
  assert.deepEqual(reminderTurn.idleMessage(unknown.payload, 'What the hook could read.', unknown.env), { message: 'What the hook could read.', earlier: R });
  assert.deepEqual(reminderTurn.idleMessage(unknown.payload, R, unknown.env), { message: R });
  assert.deepEqual(reminderTurn.idleMessage(unknown.payload, null, unknown.env), { message: R });
  assert.equal(reminderTurn.runSummary(unknown.env), null);
});

test('codex: the reminder and a message from another agent arrive in one item', () => {
  const w = world(codex);
  w.ask();
  w.write(message('user', `<hook_prompt hook_run_id="a">${REMINDER}</hook_prompt>`, '<hook_prompt hook_run_id="b">FLEET</hook_prompt>'), codex.answer('Reported.'));
  assert.equal(reminderTurn.isReminderTurn(w.end('Reported.'), w.env), false);
});

test('cursor: only a completed follow-up of our own reminder is left out', () => {
  const w = world(claude);
  const stop = { conversation_id: 'k1', generation_id: 'g1', status: 'completed', loop_count: 0, transcript_path: null };
  assert.equal(reminderTurn.isReminderTurn({ ...stop, loop_count: 1 }, w.env), false, 'no reminder asked');
  reminderTurn.remember(stop, null, w.env);
  assert.equal(reminderTurn.isReminderTurn({ ...stop, loop_count: 1 }, w.env), true);
  assert.equal(reminderTurn.isReminderTurn({ ...stop, loop_count: 1, status: 'error' }, w.env), false);
  assert.equal(reminderTurn.isReminderTurn(stop, w.env), false, 'the next turn of a person');
});

test('the note is private, replaces a planted link and is read through none', { skip: process.platform === 'win32' }, () => {
  const w = world(claude);
  w.ask();
  const [note] = w.notes();
  assert.equal(fs.statSync(note).mode & 0o777, 0o600);
  // The same note behind a link.
  const target = path.join(w.home, 'target');
  fs.renameSync(note, target);
  fs.symlinkSync(target, note);
  w.write(claude.reminder, claude.answer(N));
  assert.equal(reminderTurn.isReminderTurn(w.end(N), w.env), false, 'a link is not read');
  reminderTurn.remember(w.payload, 'another answer', w.env);
  assert.match(fs.readFileSync(target, 'utf8'), /THE REAL ANSWER/, 'and not written through');
  assert.ok(fs.lstatSync(note).isFile());
  assert.deepEqual(w.notes(), [note], 'no temporary file stays behind');
});

test('without a directory of its own there is no note, and everything is sent', () => {
  const w = world(claude);
  const { TMPDIR, ...env } = w.env;
  reminderTurn.remember(w.payload, R, env);
  w.write(claude.reminder, claude.answer(N));
  assert.equal(reminderTurn.isReminderTurn(w.end(N), env), false);
  assert.equal(reminderTurn.idleMessage(w.payload, N, env), null);
  assert.equal(reminderTurn.runSummary(env), null);
  reminderTurn.promptSubmitted(w.payload, env);
});

test('the note lies outside everything a pause saves', () => {
  const entrypoint = fs.readFileSync(path.join(__dirname, '..', '..', 'common', 'entrypoint-common.sh'), 'utf8');
  assert.match(entrypoint, /^export TMPDIR="\$HOME\/tmp"$/m);
  for (const agent of ['claude', 'codex', 'cursor']) {
    const { stateDir } = require(`../../${agent}/driver.js`);
    assert.match(path.relative(stateDir, 'tmp'), /^\.\./, agent);
  }
});
