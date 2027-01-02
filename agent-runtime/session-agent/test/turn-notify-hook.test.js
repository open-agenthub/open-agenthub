'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createServer } = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const runtimeRoot = path.join(__dirname, '..', '..');
const hookPath = path.join(runtimeRoot, 'common', 'turn-notify-hook.mjs');
const codexWrapper = path.join(runtimeRoot, 'codex', 'turn-notify-hook.js');

// Field names as Codex 0.160.0 hands them to a managed Stop hook (probed against the
// pinned CLI in the runtime image; see docs/chat-relay.md).
const codexStop = {
  session_id: '01a122d9-55f0-73d3-8adf-6d0ea090b750',
  turn_id: '01a122d9-5625-7020-8e72-ad62a3340e92',
  transcript_path: '/home/agent/.codex/sessions/2026/10/09/rollout-2026-10-09T22-47-11-01a122d9.jsonl',
  cwd: '/workspace',
  hook_event_name: 'Stop',
  model: 'gpt-5.4',
  permission_mode: 'default',
  stop_hook_active: false,
  last_assistant_message: 'Which branch should I use?'
};
// Cursor's stop payload (cursor.com/docs/hooks): no transcript, no message.
const cursorStop = { conversation_id: 'c1', generation_id: 'g1', hook_event_name: 'stop',
  status: 'completed', loop_count: 0, transcript_path: null };

const interactive = { AGENTHUB_MODE: 'interactive' };

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-notify-'));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rolloutLine(role, text, type = 'output_text') {
  return JSON.stringify({ timestamp: 't', type: 'response_item',
    payload: { type: 'message', id: 'm', role, content: [{ type, text }] } });
}

function startCallbackServer(status = 204) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push({ path: request.url, token: request.headers['x-agent-token'], body: JSON.parse(body) });
      response.writeHead(status);
      response.end();
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    requests,
    url: `http://127.0.0.1:${server.address().port}/internal/sessions/s1`,
    close: () => new Promise(done => server.close(done))
  })));
}

// Asynchronous on purpose: the callback server lives in this process, and a synchronous
// exec would block the loop that has to accept the hook's connection.
function runHook(file, input, env) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [file], {
      env: { ...process.env, AGENTHUB_MODE: undefined, ...env },
      encoding: 'utf8', timeout: 10_000
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

test('an interactive Codex turn ends in a question carrying the last assistant message', async () => {
  const { decide } = await import('../../common/turn-notify-hook.mjs');
  assert.deepEqual(decide(codexStop, interactive),
    { event: 'question', message: 'Which branch should I use?' });
});

test('exec, autonomous and scheduled sessions send nothing: "finished" follows the process', async () => {
  // A "question" there would open a thread for an answer nobody can give.
  const { decide } = await import('../../common/turn-notify-hook.mjs');
  for (const mode of ['autonomous', 'scheduled', 'Autonomous']) {
    assert.equal(decide(codexStop, { AGENTHUB_MODE: mode }), null, mode);
    assert.equal(decide(cursorStop, { AGENTHUB_MODE: mode }), null, mode);
  }
  // Unset means interactive, as it does for the driver and the policy hook.
  assert.ok(decide(codexStop, {}));
});

test('only the reminder\'s own continuation is left out; one that answered someone is sent', async () => {
  const { remember, REMINDER } = require('../../common/reminder-turn');
  const dir = tempDir();
  const transcript = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(transcript, rolloutLine('assistant', 'The real answer.') + '\n');
  const server = await startCallbackServer();
  const env = { ...interactive, HOME: dir, TMPDIR: dir, CODEX_HOME: dir, AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok' };
  const stop = { ...codexStop, transcript_path: transcript, last_assistant_message: 'The real answer.' };
  const say = (...rows) => fs.appendFileSync(transcript, rows.join('\n') + '\n');
  try {
    remember(stop, 'The real answer.', env);
    say(rolloutLine('user', `<hook_prompt hook_run_id="stop:1">${REMINDER}</hook_prompt>`, 'input_text'), rolloutLine('assistant', 'Nothing new.'));
    await runHook(codexWrapper, { ...stop, stop_hook_active: true, last_assistant_message: 'Nothing new.' }, env);
    assert.equal(server.requests.length, 0);
    assert.deepEqual(fs.readdirSync(dir), ['rollout.jsonl'], 'the note is used up');
    // The next continuation of the same turn answers another agent.
    say(rolloutLine('user', '<hook_prompt hook_run_id="stop:2">A peer asks</hook_prompt>', 'input_text'), rolloutLine('assistant', 'For the peer.'));
    await runHook(codexWrapper, { ...stop, stop_hook_active: true, last_assistant_message: 'For the peer.' }, env);
    assert.deepEqual(server.requests.map(({ body: { turn, ...body } }) => body), [{ event: 'question', message: 'For the peer.', idle: true, continued: true }]);
    // Every report of a turn names it alike, and no id of the CLI leaves the pod.
    await runHook(codexWrapper, stop, env);
    await runHook(codexWrapper, { ...stop, turn_id: 'another' }, env);
    const [added, first, later] = server.requests.map(request => request.body.turn);
    assert.match(added, /^[0-9a-f]{32}$/);
    assert.equal(first, added);
    assert.notEqual(later, added);
  } finally {
    await server.close();
  }
});

test('the first stop of a turn leaves the note the reminder hook writes beside it', async () => {
  const { remember } = require('../../common/reminder-turn');
  const dir = tempDir();
  const env = { ...interactive, HOME: dir, TMPDIR: dir };
  remember(codexStop, 'answer', env);
  const before = fs.readdirSync(dir);
  await runHook(codexWrapper, codexStop, env);
  assert.deepEqual(fs.readdirSync(dir), before);
});

test('the TUI\'s title-generation helper thread is not the user\'s turn', async () => {
  // Probed on 0.160.0: after the first answer the TUI runs a sub-session that writes no
  // rollout file, and its Stop arrives with the generated title as the last message.
  const { decide } = await import('../../common/turn-notify-hook.mjs');
  const helper = { ...codexStop, session_id: 'other', transcript_path: null,
    permission_mode: 'bypassPermissions', last_assistant_message: 'Answer the branch question' };
  assert.equal(decide(helper, interactive), null);
  assert.equal(decide({ ...helper, transcript_path: undefined }, interactive), null);
  // A missing rollout *file* is a different matter: the path is given, so it is a user turn.
  assert.ok(decide({ ...codexStop, last_assistant_message: null, transcript_path: '/nonexistent/rollout.jsonl' }, interactive));
});

test('Cursor gets a generic question; an abort is someone at the keyboard, an error is not', async () => {
  const { decide } = await import('../../common/turn-notify-hook.mjs');
  const body = decide(cursorStop, interactive);
  assert.equal(body.event, 'question');
  assert.match(body.message, /waiting for your reply/);
  assert.equal(decide({ ...cursorStop, status: 'aborted' }, interactive), null);
  assert.ok(decide({ ...cursorStop, status: 'error' }, interactive));
});

test('without last_assistant_message the transcript\'s last assistant text is used', async () => {
  const { decide, lastAssistantMessage } = await import('../../common/turn-notify-hook.mjs');
  const dir = tempDir();
  const transcript = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'session_meta', payload: { id: 'x' } }),
    rolloutLine('user', 'Say something.', 'input_text'),
    rolloutLine('assistant', 'First answer.'),
    rolloutLine('user', 'And again?', 'input_text'),
    rolloutLine('assistant', 'Second answer, the one to relay.'),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Second answer, the one to relay.' } }),
    'not json at all',
    ''
  ].join('\n'));

  const home = { ...interactive, HOME: dir };
  assert.equal(lastAssistantMessage(transcript, fs, home), 'Second answer, the one to relay.');
  const body = decide({ ...codexStop, last_assistant_message: null, transcript_path: transcript }, home);
  assert.equal(body.message, 'Second answer, the one to relay.');

  // Claude-style transcripts are read as well, so the extraction is not tied to one rollout shape.
  const claude = path.join(dir, 'claude.jsonl');
  fs.writeFileSync(claude, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello from Claude' }] } })
  ].join('\n'));
  assert.equal(lastAssistantMessage(claude, fs, home), 'Hello from Claude');
});

test('a missing, empty or unreadable transcript falls back to the generic message', async () => {
  const { decide, lastAssistantMessage } = await import('../../common/turn-notify-hook.mjs');
  const dir = tempDir();
  const empty = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  const home = { HOME: dir };
  assert.equal(lastAssistantMessage(empty, fs, home), null);
  assert.equal(lastAssistantMessage(path.join(dir, 'missing.jsonl'), fs, home), null);
  assert.equal(lastAssistantMessage(null, fs, home), null);
  // A transcript with only user turns has nothing to relay either.
  const users = path.join(dir, 'users.jsonl');
  fs.writeFileSync(users, rolloutLine('user', 'hello', 'input_text'));
  assert.equal(lastAssistantMessage(users, fs, home), null);

  const body = decide({ ...codexStop, last_assistant_message: '   ', transcript_path: path.join(dir, 'missing.jsonl') }, interactive);
  assert.match(body.message, /waiting for your reply/);
});

test('only a transcript under $CODEX_HOME or $HOME is read; links and dot-segments out of it are not', async () => {
  const { decide, lastAssistantMessage, transcriptInHome } = await import('../../common/turn-notify-hook.mjs');
  const home = tempDir();
  const codexHome = tempDir();
  const outside = tempDir();
  const answer = rolloutLine('assistant', 'text the owner never chose to share');
  const secret = path.join(outside, 'secret.jsonl');
  fs.writeFileSync(secret, answer);
  const rollout = path.join(codexHome, 'sessions', 'rollout.jsonl');
  fs.mkdirSync(path.dirname(rollout));
  fs.writeFileSync(rollout, rolloutLine('assistant', 'the rollout answer'));
  const env = { ...interactive, HOME: home, CODEX_HOME: codexHome };

  assert.equal(lastAssistantMessage(rollout, fs, env), 'the rollout answer');
  // A file outside both roots, reached directly, through `..`, or through a link in the home.
  assert.equal(lastAssistantMessage(secret, fs, env), null);
  assert.equal(lastAssistantMessage(path.join(home, '..', path.basename(outside), 'secret.jsonl'), fs, env), null);
  fs.symlinkSync(secret, path.join(home, 'link.jsonl'));
  assert.equal(lastAssistantMessage(path.join(home, 'link.jsonl'), fs, env), null);
  fs.symlinkSync(outside, path.join(home, 'dir-link'));
  assert.equal(lastAssistantMessage(path.join(home, 'dir-link', 'secret.jsonl'), fs, env), null);
  // A relative path would be resolved against whatever directory the CLI ran the hook in.
  assert.equal(transcriptInHome('secret.jsonl', env), null);
  // A home of "/" would admit everything.
  assert.equal(transcriptInHome(secret, { HOME: '/' }), null);
  // Nor is a directory under the home.
  assert.equal(lastAssistantMessage(path.join(codexHome, 'sessions'), fs, env), null);

  const body = decide({ ...codexStop, last_assistant_message: null, transcript_path: path.join(home, 'link.jsonl') }, env);
  assert.match(body.message, /waiting for your reply/);
});

test('long answers leave the hook whole, and one no chat could carry as a sentence', async () => {
  const { decide } = await import('../../common/turn-notify-hook.mjs');
  const long = 'x'.repeat(40_000) + '😀';
  assert.equal(decide({ ...codexStop, last_assistant_message: long }, interactive).message, long);
  assert.match(decide({ ...codexStop, last_assistant_message: 'é'.repeat(128 * 1024 + 1) }, interactive).message, /^The answer is too long for chat\./);
});

test('run as a command in interactive mode it POSTs the question to /notify', async () => {
  const server = await startCallbackServer();
  try {
    const out = await runHook(hookPath, codexStop, {
      ...interactive, AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok'
    });
    assert.equal(out, '', 'Codex rejects plain text on Stop, so stdout stays empty');
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].path, '/internal/sessions/s1/notify');
    assert.equal(server.requests[0].token, 'tok');
    // Run directly, as Cursor runs it: Cursor has no structured question, so its turn end counts.
    const { turn, ...body } = server.requests[0].body;
    assert.deepEqual(body, { event: 'question', message: 'Which branch should I use?' });
    assert.equal(typeof turn, 'string');
  } finally {
    await server.close();
  }
});

test('run as a command in exec mode it sends nothing', async () => {
  const server = await startCallbackServer();
  try {
    const out = await runHook(hookPath, codexStop, {
      AGENTHUB_MODE: 'autonomous', AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok'
    });
    assert.equal(out, '');
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test('nothing that can go wrong breaks the turn: bad payload, no callback, dead callback, 500', async () => {
  const env = { ...interactive, AGENTHUB_CALLBACK_TOKEN: 'tok' };
  for (const input of ['', 'not json', '[]', 'null']) {
    assert.equal(await runHook(hookPath, input, { ...env, AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:9/x' }), '');
  }
  assert.equal(await runHook(hookPath, codexStop, { ...env, AGENTHUB_CALLBACK_URL: undefined }), '');
  assert.equal(await runHook(hookPath, codexStop, { ...env, AGENTHUB_CALLBACK_URL: 'ftp://127.0.0.1/x' }), '');
  const failing = await startCallbackServer(500);
  try {
    assert.equal(await runHook(hookPath, codexStop, { ...env, AGENTHUB_CALLBACK_URL: failing.url }), '');
    assert.equal(failing.requests.length, 1);
  } finally {
    await failing.close();
  }
});

test('the codex wrapper runs the shared hook from its managed directory', async () => {
  const server = await startCallbackServer();
  try {
    await runHook(codexWrapper, codexStop, {
      ...interactive, AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok'
    });
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].body.event, 'question');
    // #343: Codex asks through request_user_input; its turn end is idle, not a pending question.
    assert.equal(server.requests[0].body.idle, true);
  } finally {
    await server.close();
  }
});

test('Codex and Cursor wire the relay notification to their end-of-turn hook', () => {
  const requirements = fs.readFileSync(path.join(runtimeRoot, 'codex', 'requirements.toml'), 'utf8');
  // Under managed_dir and via the wrapper, for the same reason as the skill reminder.
  assert.match(requirements, /command = "node \/opt\/session-agent\/codex\/turn-notify-hook\.js"/);
  const stopSection = requirements.slice(requirements.indexOf('[[hooks.Stop]]'));
  assert.ok(stopSection.includes('turn-notify-hook.js'), 'the notification is a Stop hook');

  const { hooksConfig } = require('../../cursor/hooks-config.js');
  const cursor = JSON.parse(hooksConfig('/opt/session-agent'));
  assert.ok(cursor.hooks.stop.some(h => h.command === 'node /opt/session-agent/common/turn-notify-hook.mjs'));
  // The reminder keeps its loop limit; the notification must not continue the turn at all.
  const notify = cursor.hooks.stop.find(h => h.command.includes('turn-notify-hook'));
  assert.equal(notify.loop_limit, undefined);
});
