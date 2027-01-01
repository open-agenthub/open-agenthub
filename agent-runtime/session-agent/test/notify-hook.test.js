'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');

const sessionAgentDir = path.join(__dirname, '..');
const bashPath = process.platform === 'win32'
  ? 'C:\\Program Files\\Git\\bin\\bash.exe'
  : 'bash';
const hookPath = path.join('..', 'claude', 'hooks', 'notify-hook.sh');

function runtimeEnvironment(environment) {
  return {
    ...process.env,
    ...environment,
    ...(process.platform === 'win32' ? {
      AGENTHUB_NODE_BIN: '/c/Program Files/nodejs/node.exe',
      AGENTHUB_CURL_BIN: '/c/Windows/System32/curl.exe'
    } : {})
  };
}

function startCallbackServer() {
  const requests = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push({ path: request.url, run: request.headers['x-agent-run'], body: JSON.parse(body) });
      response.writeHead(204);
      response.end();
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        requests,
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise(done => server.close(done))
      });
    });
  });
}

function runHook(input, environment) {
  return new Promise((resolve, reject) => {
    const child = spawn(bashPath, [hookPath], {
      cwd: sessionAgentDir,
      env: runtimeEnvironment(environment),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`hook timed out; stderr: ${stderr}`));
    }, 10000);
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('close', code => { clearTimeout(timeout); resolve({ code, stderr }); });
    child.stdin.end(JSON.stringify(input));
  });
}

test('forwards a genuine waiting-for-input notification', async () => {
  const server = await startCallbackServer();
  try {
    const { code } = await runHook(
      { message: 'Claude is waiting for your input' },
      { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok' }
    );
    assert.equal(code, 0);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].path, '/notify');
    assert.equal(server.requests[0].body.event, 'question');
    assert.equal(server.requests[0].body.message, 'Claude is waiting for your input');
  } finally {
    await server.close();
  }
});

test('names the run it belongs to, in a scheduled run only', async () => {
  const server = await startCallbackServer();
  try {
    for (const run of [{}, { AGENTHUB_RUN_UID: '' }, { AGENTHUB_RUN_UID: 'run-a' }])
      await runHook({ message: 'Claude is waiting for your input' },
        { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok', ...run });
    assert.deepEqual(server.requests.map(request => request.run), [undefined, undefined, 'run-a']);
  } finally {
    await server.close();
  }
});

test('drops tool-permission notifications by their type (PreToolUse flow handles those)', async () => {
  const server = await startCallbackServer();
  try {
    for (const payload of [
      { message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' },
      { message: 'Permission required for Bash command', notification_type: 'permission_prompt' },
      { message: 'Logged in', notification_type: 'auth_success' },
      // An older CLI without notification_type: only its one fixed phrase is a permission prompt.
      { message: 'Claude needs your permission to use Bash' }
    ]) {
      const { code } = await runHook(payload, { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok' });
      assert.equal(code, 0);
    }
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test('forwards a question that merely mentions permission', async () => {
  // The old filter matched /permission/i against the message text and swallowed exactly the
  // questions it was meant to deliver.
  const server = await startCallbackServer();
  try {
    await runHook(
      { message: 'Claude is waiting for your input', notification_type: 'idle_prompt' },
      { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok' }
    );
    await runHook(
      { message: 'Do I have permission to force-push, or should I open a PR?', notification_type: 'elicitation_dialog' },
      { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok' }
    );
    assert.deepEqual(server.requests.map(r => r.body.message), [
      'Claude is waiting for your input',
      'Do I have permission to force-push, or should I open a PR?'
    ]);
    // #343: the idle notification opens the chat thread but is marked idle, so the hub does not
    // take it for an open question; a real question carries no such mark.
    assert.deepEqual(server.requests.map(r => r.body.idle), [true, undefined]);
  } finally {
    await server.close();
  }
});

test('replaces the generic message with the last assistant text from transcript_path', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-notify-'));
  const transcript = path.join(dir, 'session.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'deploy it' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer.' }] } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [
      { type: 'text', text: 'Two targets exist.' },
      { type: 'text', text: 'Which one, staging or production?' }
    ] } }),
    // The latest assistant line is a tool call with no text: not what a person should read.
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }),
    '{"type":"assistant","message":{"content":[{"type":"text","text":"cut off'
  ].join('\n') + '\n');
  const server = await startCallbackServer();
  try {
    const { code } = await runHook(
      { message: 'Claude is waiting for your input', notification_type: 'idle_prompt', transcript_path: transcript },
      { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok', HOME: dir }
    );
    assert.equal(code, 0);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].body.message, 'Two targets exist.\nWhich one, staging or production?');
    assert.equal(server.requests[0].body.event, 'question');
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('long answers leave the hook whole, and one no chat could carry as a sentence', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-notify-long-'));
  const transcript = path.join(dir, 'session.jsonl');
  const server = await startCallbackServer();
  try {
    // 200,000 characters are more than one command argument may hold.
    for (const size of [200_000, 300_000]) {
      fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(size) }] } }) + '\n');
      await runHook({ message: 'waiting', notification_type: 'idle_prompt', transcript_path: transcript },
        { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok', HOME: dir, TMPDIR: dir });
    }
    assert.deepEqual(server.requests.map(request => request.body.message),
      ['x'.repeat(200_000), 'The answer is too long for chat. Read it in the session.']);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed model call is marked, and only when it is the last text', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-notify-failed-'));
  const transcript = path.join(dir, 'session.jsonl');
  const server = await startCallbackServer();
  const row = (text, extra) => fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] }, ...extra }) + '\n');
  try {
    for (const write of [() => row('API Error: 400', { isApiErrorMessage: true }), () => row('Done.')]) {
      write();
      await runHook({ message: 'waiting', notification_type: 'idle_prompt', transcript_path: transcript },
        { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok', HOME: dir, TMPDIR: dir });
    }
    assert.deepEqual(server.requests.map(request => request.body), [
      { message: 'API Error: 400', event: 'question', idle: true, failed: true },
      { message: 'Done.', event: 'question', idle: true }
    ]);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the idle notice after the skill reminder carries the answer before it', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const { remember, REMINDER } = require('../../common/reminder-turn');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-notify-reminder-'));
  const transcript = path.join(dir, 'session.jsonl');
  const row = value => fs.appendFileSync(transcript, JSON.stringify(value) + '\n');
  const answer = text => row({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const server = await startCallbackServer();
  const env = { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok', HOME: dir, TMPDIR: dir };
  const payload = { session_id: 's', prompt_id: 'p', transcript_path: transcript, message: 'Claude is waiting for your input', notification_type: 'idle_prompt' };
  try {
    for (const meanwhile of [false, true, 'reworded']) {
      answer('The real answer.');
      remember(payload, 'The real answer.', env);
      row({ type: 'user', isMeta: true, message: { role: 'user', content: (meanwhile === 'reworded' ? 'A hook says: ' : 'Stop hook feedback:\n') + REMINDER } });
      if (meanwhile) row({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'And the tests?' } });
      answer(meanwhile ? 'The tests pass.' : 'Nothing new.');
      await runHook(payload, env);
      assert.deepEqual(fs.readdirSync(dir), ['session.jsonl'], 'the note is used up');
    }
    // Without a note, as with a turn that had no reminder: the last text, as ever.
    await runHook(payload, env);
    assert.deepEqual(server.requests.map(({ body: { turn, ...body } }) => { assert.match(turn, /^[0-9a-f]{32}$/); return body; }), [
      { message: 'The real answer.', event: 'question', idle: true },
      { message: 'The tests pass.', event: 'question', idle: true, earlier: 'The real answer.', continued: true },
      { message: 'The tests pass.', event: 'question', idle: true, earlier: 'The real answer.', continued: true },
      { message: 'The tests pass.', event: 'question', idle: true }
    ]);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps the notification message when transcript_path cannot be read', async () => {
  const server = await startCallbackServer();
  try {
    await runHook(
      { message: 'Claude is waiting for your input', notification_type: 'idle_prompt', transcript_path: '/nonexistent/x.jsonl' },
      { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok' }
    );
    assert.equal(server.requests[0].body.message, 'Claude is waiting for your input');
  } finally {
    await server.close();
  }
});

test('reads no transcript_path outside $HOME, directly, through `..` or through a symlink', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-notify-home-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-notify-outside-'));
  const secret = path.join(outside, 'secret.jsonl');
  fs.writeFileSync(secret, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'not for the chat' }] } }) + '\n');
  fs.symlinkSync(secret, path.join(home, 'link.jsonl'));
  const server = await startCallbackServer();
  try {
    for (const transcriptPath of [secret, path.join(home, '..', path.basename(outside), 'secret.jsonl'), path.join(home, 'link.jsonl')]) {
      await runHook(
        { message: 'Claude is waiting for your input', notification_type: 'idle_prompt', transcript_path: transcriptPath },
        { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok', HOME: home }
      );
    }
    assert.deepEqual(server.requests.map(r => r.body.message), Array(3).fill('Claude is waiting for your input'));
  } finally {
    await server.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('falls back to a default message when the payload is malformed', async () => {
  const server = await startCallbackServer();
  try {
    const child = spawn(bashPath, [hookPath], {
      cwd: sessionAgentDir,
      env: runtimeEnvironment({ AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'tok' }),
      stdio: ['pipe', 'ignore', 'ignore']
    });
    child.stdin.end('this is not json');
    await new Promise(resolve => child.on('close', resolve));

    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].body.message, 'The agent is waiting for your reply.');
  } finally {
    await server.close();
  }
});
