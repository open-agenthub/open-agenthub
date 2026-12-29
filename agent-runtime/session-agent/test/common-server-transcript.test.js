'use strict';

// GET /agenthub/transcript, which the hub follows a running session's conversation with, and
// the refresh of the presigned upload urls (#111, docs/transcripts.md).
const assert = require('node:assert/strict');
const test = require('node:test');

const { createHarness, requestHttp, tick } = require('./common-server-harness');

const FILE = '/home/agent/.claude/projects/-workspace-repo/s.jsonl';
const auth = { 'X-Agent-Token': 'correct-token' };

test('live transcript masks file and env secrets before persistence and preserves raw byte cursors', async () => {
  const first = JSON.stringify({ text: 'file-secret-4567 and env-secret-0123 größer' }) + '\n';
  const second = JSON.stringify({ text: 'env-secret-0123 again' }) + '\n';
  const files = { [FILE]: first + second, '/secrets/API_TOKEN': 'file-secret-4567' };
  const harness = transcriptHarness(files, {
    AGENTHUB_SECRETS_DIR: '/secrets', AGENTHUB_SECRET_ENV: 'DEPLOY_TOKEN', DEPLOY_TOKEN: 'env-secret-0123'
  });
  const response = await requestHttp(harness, 'GET', '/agenthub/transcript', auth);
  assert.equal(response.body, (first + second).replaceAll('file-secret-4567', '[secret:API_TOKEN]').replaceAll('env-secret-0123', '[secret:DEPLOY_TOKEN]'));
  assert.equal(response.headers['content-length'], Buffer.byteLength(response.body));
  assert.equal(response.headers['x-transcript-next'], String(Buffer.byteLength(first + second)));
  assert.equal(response.headers['x-transcript-size'], String(Buffer.byteLength(first + second)));
  const page = await requestHttp(harness, 'GET', '/agenthub/transcript?from=' + Buffer.byteLength(first), auth);
  assert.equal(page.body, second.replaceAll('env-secret-0123', '[secret:DEPLOY_TOKEN]'));
  files['/secrets/API_TOKEN'] = 'rotated-file-secret';
  files[FILE] += JSON.stringify({ text: 'rotated-file-secret' }) + '\n';
  const rotated = await requestHttp(harness, 'GET', '/agenthub/transcript?from=' + response.headers['x-transcript-next'], auth);
  assert.equal(rotated.body, JSON.stringify({ text: '[secret:API_TOKEN]' }) + '\n');
  assert.equal(files[FILE].startsWith(first + second), true);
});

function transcriptHarness(files, environment = {}) {
  return createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token', ...environment },
    { findTranscript: () => (FILE in files ? FILE : null) }, { files });
}

test('mask expansion stays within the wire limit without skipping records', async () => {
  const line = JSON.stringify({ text: '12345678'.repeat(240_000) }) + '\n';
  const raw = line.repeat(4);
  const harness = transcriptHarness({ [FILE]: raw }, {
    AGENTHUB_SECRET_ENV: 'LONG_SECRET_NAME', LONG_SECRET_NAME: '12345678'
  });
  let from = 0;
  let lines = 0;
  while (from < Buffer.byteLength(raw)) {
    const page = await requestHttp(harness, 'GET', '/agenthub/transcript?from=' + from, auth);
    assert.ok(Buffer.byteLength(page.body) <= 8 * 1024 * 1024);
    assert.equal(page.body.includes('12345678'), false);
    const next = Number(page.headers['x-transcript-next']);
    assert.ok(next > from);
    lines += page.body.split('\n').length - 1;
    from = next;
  }
  assert.equal(lines, 4);
});

// #452: Codex writes an image tool result (view_image, a browser screenshot) and a compaction
// that carries images as one line of many megabytes. A record longer than the route's chunk has
// no newline inside the chunk, and the cursor stayed in front of it for good: the hub never saw
// another turn while the agent kept working.
test('a record longer than one chunk is returned slimmed and the cursor moves past it', async () => {
  const image = 'data:image/png;base64,' + 'iVBORw0KGgo'.repeat(900_000);
  const big = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1',
    output: [{ type: 'input_text', text: 'viewed noise.png' }, { type: 'input_image', image_url: image }] } }) + '\n';
  const after = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'MSG-1 sent while the turn runs' }] } }) + '\n';
  const before = '{"type":"session_meta","payload":{"id":"x"}}\n';
  const raw = before + big + after;
  assert.ok(Buffer.byteLength(big) > 8 * 1024 * 1024);
  const harness = transcriptHarness({ [FILE]: raw });
  let from = 0;
  const lines = [];
  for (let polls = 0; polls < 5 && from < Buffer.byteLength(raw); polls++) {
    const page = await requestHttp(harness, 'GET', '/agenthub/transcript?from=' + from, auth);
    assert.ok(Buffer.byteLength(page.body) <= 8 * 1024 * 1024);
    lines.push(...page.body.split('\n').filter(Boolean));
    const next = Number(page.headers['x-transcript-next']);
    assert.ok(next > from, 'the cursor must move, it stayed at ' + from);
    from = next;
  }
  assert.equal(from, Buffer.byteLength(raw));
  assert.equal(lines.length, 3);
  assert.equal(lines[0], before.trim());
  assert.equal(lines[2], after.trim());
  const slim = JSON.parse(lines[1]);
  assert.equal(slim.payload.call_id, 'c1');
  assert.equal(slim.payload.output[0].text, 'viewed noise.png');
  assert.ok(slim.payload.output[1].image_url.length < 10_000);
  assert.ok(Buffer.byteLength(lines[1]) < 2 * 1024 * 1024);
});

test('an oversized record is masked before it is cut, so no part of a secret leaves the pod', async () => {
  const secret = 'oversized-secret-' + 'q'.repeat(40);
  // Starts just before the 2,048 characters a cut string keeps, so cutting first would leave
  // the secret's first characters in the page.
  const text = 'z'.repeat(2040) + secret + 'z'.repeat(9 * 1024 * 1024);
  const line = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: text } }) + '\n';
  const harness = transcriptHarness({ [FILE]: line, '/secrets/BIG_TOKEN': secret }, { AGENTHUB_SECRETS_DIR: '/secrets' });
  const page = await requestHttp(harness, 'GET', '/agenthub/transcript?from=0', auth);
  assert.equal(page.headers['x-transcript-next'], String(Buffer.byteLength(line)));
  assert.equal(page.body.includes('oversize'), false);
  assert.ok(page.body.includes('[secret:'));
  assert.ok(JSON.parse(page.body).payload.output.startsWith('zzz'));
});

test('an oversized record still being written holds the cursor until its line ends', async () => {
  const partial = '{"type":"response_item","payload":{"output":"' + 'a'.repeat(9 * 1024 * 1024);
  const files = { [FILE]: partial };
  const harness = transcriptHarness(files);
  const waiting = await requestHttp(harness, 'GET', '/agenthub/transcript?from=0', auth);
  assert.equal(waiting.headers['x-transcript-next'], '0');
  assert.equal(waiting.body, '');
  files[FILE] = partial + '"}}\n{"n":2}\n';
  const done = await requestHttp(harness, 'GET', '/agenthub/transcript?from=0', auth);
  assert.equal(done.headers['x-transcript-next'], String(Buffer.byteLength(partial + '"}}\n')));
  assert.ok(JSON.parse(done.body).payload.output.length < 10_000);
});

test('transcript route refuses a caller without the callback token', async () => {
  const harness = transcriptHarness({ [FILE]: '{"a":1}\n' });
  const response = await requestHttp(harness, 'GET', '/agenthub/transcript?from=0', { 'X-Agent-Token': 'wrong' });
  assert.equal(response.status, 401);
  assert.equal(response.body.includes('"a"'), false);
});

test('transcript route answers an empty page before the CLI has written its file', async () => {
  const harness = transcriptHarness({});
  const response = await requestHttp(harness, 'GET', '/agenthub/transcript?from=0', auth);
  assert.equal(response.status, 200);
  assert.equal(response.headers['x-transcript-size'], '0');
  assert.equal(response.headers['x-transcript-next'], '0');
  assert.equal(response.body, '');
});

test('transcript route returns whole lines from the offset and holds back a line still being written', async () => {
  const first = '{"type":"user","n":1}\n';
  const second = '{"type":"assistant","n":2,"text":"größer"}\n';
  const files = { [FILE]: first + second + '{"type":"assis' };
  const harness = transcriptHarness(files);

  const all = await requestHttp(harness, 'GET', '/agenthub/transcript?from=0', auth);
  assert.equal(all.status, 200);
  assert.equal(all.body, first + second);
  assert.equal(all.headers['x-transcript-next'], String(Buffer.byteLength(first + second)));
  assert.equal(all.headers['x-transcript-size'], String(Buffer.byteLength(files[FILE])));

  // Offsets count bytes, so a multi-byte character before the cursor does not shift it.
  const rest = await requestHttp(harness, 'GET', '/agenthub/transcript?from=' + Buffer.byteLength(first), auth);
  assert.equal(rest.body, second);

  // The half line comes once it is finished, from the cursor the last answer gave.
  const cursor = all.headers['x-transcript-next'];
  const waiting = await requestHttp(harness, 'GET', '/agenthub/transcript?from=' + cursor, auth);
  assert.equal(waiting.body, '');
  assert.equal(waiting.headers['x-transcript-next'], cursor);
  files[FILE] += 'tant"}\n';
  const finished = await requestHttp(harness, 'GET', '/agenthub/transcript?from=' + cursor, auth);
  assert.equal(finished.body, '{"type":"assistant"}\n');
});

test('transcript route reports the size of a file shorter than the cursor so the hub starts over', async () => {
  const harness = transcriptHarness({ [FILE]: '{"n":1}\n' });
  const response = await requestHttp(harness, 'GET', '/agenthub/transcript?from=500', auth);
  assert.equal(response.status, 200);
  assert.equal(response.headers['x-transcript-size'], '8');
  assert.equal(response.body, '');
});

test('transcript route rejects an offset that is not a byte count', async () => {
  const harness = transcriptHarness({ [FILE]: '{"n":1}\n' });
  for (const from of ['-1', 'abc', '1e3']) {
    const response = await requestHttp(harness, 'GET', '/agenthub/transcript?from=' + from, auth);
    assert.equal(response.status, 400, from);
  }
});

test('upload urls are refreshed from the hub every six hours and used by the next uploads', async () => {
  const fresh = {
    statePutUrl: 'https://storage.invalid/state?sig=new',
    scrollbackPutUrl: 'https://storage.invalid/scroll?sig=new',
    transcriptPutUrl: 'https://storage.invalid/transcript?sig=new'
  };
  const harness = createHarness({
    AGENTHUB_CALLBACK_URL: 'https://backend.invalid/internal/session',
    AGENTHUB_CALLBACK_TOKEN: 'correct-token',
    AGENTHUB_SCROLLBACK_PUT_URL: 'https://storage.invalid/scroll?sig=old'
  }, {}, {
    fetchResponse: url => url.endsWith('/artifact-urls')
      ? { ok: true, json: async () => fresh, text: async () => '' }
      : undefined
  });
  const refreshes = () => harness.requests.filter(r => r.url.endsWith('/artifact-urls'));

  for (let i = 0; i < 719; i++) harness.intervals[0].callback();
  await tick();
  assert.equal(refreshes().length, 0);
  assert.ok(harness.commands.some(c => c.file === 'curl' && c.args.includes('https://storage.invalid/scroll?sig=old')));

  harness.intervals[0].callback();
  await tick();
  assert.equal(refreshes().length, 1);
  assert.equal(refreshes()[0].options.method, 'POST');
  assert.equal(refreshes()[0].options.headers['X-Agent-Token'], 'correct-token');

  harness.commands.length = 0;
  harness.intervals[0].callback();
  await tick();
  const upload = harness.commands.find(c => c.file === 'curl' && c.args.includes('/tmp/agenthub-scrollback-proof/scrollback.log'));
  assert.equal(upload.args.at(-1), 'https://storage.invalid/scroll?sig=new');
});

test('a refreshed value that is not an http(s) url is not taken', async () => {
  const harness = createHarness({
    AGENTHUB_CALLBACK_URL: 'https://backend.invalid/internal/session',
    AGENTHUB_CALLBACK_TOKEN: 'correct-token',
    AGENTHUB_SCROLLBACK_PUT_URL: 'https://storage.invalid/scroll?sig=old'
  }, {}, {
    fetchResponse: url => url.endsWith('/artifact-urls')
      ? { ok: true, json: async () => ({ scrollbackPutUrl: '--output=/home/agent/.bashrc' }) }
      : undefined
  });
  for (let i = 0; i < 720; i++) harness.intervals[0].callback();
  await tick();
  harness.commands.length = 0;
  harness.intervals[0].callback();
  await tick();
  const upload = harness.commands.find(c => c.file === 'curl' && c.args.includes('/tmp/agenthub-scrollback-proof/scrollback.log'));
  assert.equal(upload.args.at(-1), 'https://storage.invalid/scroll?sig=old');
});

// A resumed pod's transcript comes from a state archive written at most every two minutes; the
// hub's copy is at most 30 seconds old (#146).
function resumeHarness(restored, stored, options = {}) {
  return createHarness({
    AGENTHUB_TRANSCRIPT_PUT_URL: options.put || '',
    AGENTHUB_CALLBACK_TOKEN: 'correct-token',
    AGENTHUB_RESUME: '1',
    AGENTHUB_CALLBACK_URL: 'https://hub.invalid/internal/sessions/s1'
  }, { findTranscript: () => FILE }, {
    files: { [FILE]: restored },
    // The release timer is what a hub that never answers runs into; it must not fire on its own.
    setTimeout: () => 0,
    fetchResponse: url => url.endsWith('/transcript')
      ? options.transcript || { ok: true, text: async () => stored }
      : { ok: true, text: async () => '' },
    ...options.harness
  });
}

test('a resumed session appends the turns its archive missed before the agent starts', async () => {
  const harness = resumeHarness('{"n":1}\n', '{"n":1}\n{"n":2}\n');
  await tick(); await tick();

  const ask = harness.requests.find(r => r.url === 'https://hub.invalid/internal/sessions/s1/transcript');
  assert.equal(ask.options.headers['X-Agent-Token'], 'correct-token');
  assert.equal(ask.options.method, undefined);
  const written = harness.writes.find(w => w.file === FILE + '.agenthub-tmp');
  assert.equal(Buffer.from(written.data).toString(), '{"n":1}\n{"n":2}\n');
  assert.deepEqual(harness.renames.at(-1), { from: FILE + '.agenthub-tmp', to: FILE });
  assert.equal(harness.terminals.length, 1);
});

// #620: past the history window the hub's copy is the file's newest part, which starts at a line
// inside the restored file rather than at its beginning.
const turns = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => '{"n":' + (from + i) + '}\n').join('');

test('a resumed session appends what a newest-part copy has beyond its archive', async () => {
  const harness = resumeHarness(turns(1, 10), turns(6, 14));
  await tick(); await tick();
  const written = harness.writes.find(w => w.file === FILE + '.agenthub-tmp');
  assert.equal(Buffer.from(written.data).toString(), turns(1, 14));
  assert.equal(harness.terminals.length, 1);
});

test('a newest-part copy that starts with the trimmed line is caught up without that line', async () => {
  const harness = resumeHarness(turns(1, 10), '{"type":"agenthub_history_trimmed"}\n' + turns(6, 12));
  await tick(); await tick();
  const written = harness.writes.find(w => w.file === FILE + '.agenthub-tmp');
  assert.equal(Buffer.from(written.data).toString(), turns(1, 12));
});

test('a resumed session keeps its archive when a newest-part copy is older or another history', async () => {
  // The last: a newer window followed by an older database copy, which repeats restored turns.
  for (const stored of [turns(6, 10), turns(4, 8), '{"n":6}\n{"other":1}\n', '{"n":11}\n{"n":12}\n', turns(6, 12) + turns(3, 4)]) {
    const harness = resumeHarness(turns(1, 10), stored);
    await tick(); await tick();
    assert.equal(harness.writes.filter(w => w.file.startsWith(FILE)).length, 0, JSON.stringify(stored));
    assert.equal(harness.terminals.length, 1);
  }
});

test('a resumed session keeps its archive when the hub has nothing newer or another history', async () => {
  for (const stored of ['', '{"n":1}\n', '{"other":1}\n{"other":2}\n']) {
    const harness = resumeHarness('{"n":1}\n', stored);
    await tick(); await tick();
    assert.equal(harness.writes.filter(w => w.file.startsWith(FILE)).length, 0, JSON.stringify(stored));
    assert.equal(harness.terminals.length, 1);
  }
});

test('a resumed session starts from its archive when the hub cannot be asked', async () => {
  const harness = resumeHarness('{"n":1}\n', '', { transcript: { ok: false, status: 503, text: async () => '' } });
  await tick(); await tick();
  assert.equal(harness.writes.filter(w => w.file.startsWith(FILE)).length, 0);
  assert.equal(harness.terminals.length, 1);
});

test('the restored transcript is neither served nor uploaded until it has caught up', async () => {
  let answer;
  const harness = resumeHarness('{"n":1}\n', '', {
    transcript: { ok: true, text: () => new Promise(resolve => { answer = resolve; }) },
    harness: {}
  });
  await tick(); await tick();

  // The hub would read the older file live and shrink the Workspace, or upload it over its copy.
  const early = await requestHttp(harness, 'GET', '/agenthub/transcript?from=0', auth);
  assert.equal(early.headers['x-transcript-size'], '0');
  assert.equal(harness.terminals.length, 0);

  answer('{"n":1}\n{"n":2}\n');
  await tick(); await tick();
  assert.equal(harness.terminals.length, 1);
});

test('conversation replacement changes identity even when the new file is larger and uploads its boundary', async () => {
  const next = FILE.replace('s.jsonl', 'new.jsonl');
  const files = { [FILE]: '{"old":1}\n', [next]: '{"new":"a larger conversation"}\n' };
  let active = FILE;
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token',
    AGENTHUB_CALLBACK_URL: 'https://example.com/internal/sessions/s1' },
  { findTranscript: () => active }, { files });
  const first = await requestHttp(harness, 'GET', '/agenthub/transcript?from=0', auth);
  active = next;
  const changed = await requestHttp(harness, 'GET', '/agenthub/transcript?from=' + first.headers['x-transcript-next'], auth);
  assert.notEqual(changed.headers['x-transcript-id'], first.headers['x-transcript-id']);
  const fresh = await requestHttp(harness, 'GET', '/agenthub/transcript?from=0', auth);
  assert.match(fresh.body, /Conversation cleared/);
  assert.match(fresh.body, /a larger conversation/);
  assert.equal(fresh.body.includes('"old"'), true);
  assert.ok(fresh.body.indexOf('"old"') < fresh.body.indexOf('Conversation cleared'));
  harness.intervals[0].callback();
  await tick(); await tick();
  const upload = harness.requests.find(r => r.options.method === 'PUT' && r.url.endsWith('/transcript'));
  assert.match(upload.options.body, /Conversation cleared/);
  assert.match(upload.options.body, /a larger conversation/);
});

test('resume catch-up restores only the fresh context from the owner history view', async () => {
  const restored = '{"new":1}\n';
  const stored = '{"old":1}\n{"type":"agenthub_conversation","id":"new","text":"Conversation cleared"}\n' + restored + '{"new":2}\n';
  const harness = resumeHarness(restored, stored);
  await tick(); await tick();
  const written = harness.writes.find(w => w.file === FILE + '.agenthub-tmp');
  assert.equal(Buffer.from(written.data).toString(), restored + '{"new":2}\n');
});

test('provider projections switch source identity without clearing or duplicating one native conversation', async () => {
  const snapshot = '/home/agent/.opencode/agenthub-transcripts/ses_test.jsonl';
  const native = '/home/agent/.opencode/agenthub-native-transcripts/ses_test.jsonl';
  const files = { [snapshot]: '{"type":"user","message":{"content":"recent"}}\n',
    [native]: '{"type":"user","message":{"content":"older"}}\n{"type":"assistant","message":{"content":"native"}}\n' };
  let current = snapshot;
  const driver = require('../../opencode/driver');
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' },
    { findTranscript: () => current, sameTranscriptConversation: driver.sameTranscriptConversation,
      transcriptIdentity: driver.transcriptIdentity }, { files });
  const before = await requestHttp(harness, 'GET', '/agenthub/transcript', auth);
  current = native;
  const after = await requestHttp(harness, 'GET', '/agenthub/transcript', auth);
  assert.equal(after.body, files[native]);
  assert.notEqual(before.headers['x-transcript-id'], after.headers['x-transcript-id']);
  assert(!after.body.includes('Conversation cleared'));
  current = snapshot;
  const fallback = await requestHttp(harness, 'GET', '/agenthub/transcript', auth);
  assert.equal(fallback.body, files[snapshot]);
  assert.equal(fallback.headers['x-transcript-id'], before.headers['x-transcript-id']);
});

test('a restored pointer to an unwritten path switches to the same Claude conversation without a clear (#669)', async () => {
  // Saved by a pod whose lookup named the current directory's slug, while the resumed CLI wrote
  // its conversation under the directory the autonomous run had started in.
  const phantom = '/home/agent/.claude/projects/-workspace-repo/33333333-3333-3333-3333-333333333333.jsonl';
  const real = '/home/agent/.claude/projects/-workspace/33333333-3333-3333-3333-333333333333.jsonl';
  const files = {
    '/home/agent/.test-agent/agenthub-conversation.json': JSON.stringify({ file: phantom, cleared: false }),
    [real]: '{"type":"user","message":{"content":"before"}}\n{"type":"user","message":{"content":"after convert"}}\n'
  };
  const driver = require('../../claude/driver');
  const harness = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' },
    { findTranscript: () => real, sameTranscriptConversation: driver.sameTranscriptConversation }, { files });
  const page = await requestHttp(harness, 'GET', '/agenthub/transcript?from=0', auth);
  assert.equal(page.body, files[real]);
  assert(!page.body.includes('Conversation cleared'));
});

test('a switch to a transcript nobody writes waits and keeps the growing file (#669)', async () => {
  const restored = '/home/agent/.claude/projects/-workspace/s.jsonl';
  const named = '/home/agent/.claude/projects/-workspace-repo/new.jsonl';
  const files = { [restored]: '{"type":"user","message":{"content":"before"}}\n' };
  files['/home/agent/.test-agent/agenthub-conversation.json'] = JSON.stringify({ file: restored, cleared: false });
  const restart = createHarness({ AGENTHUB_CALLBACK_TOKEN: 'correct-token' }, { findTranscript: () => named }, { files });
  files[restored] += '{"type":"user","message":{"content":"after convert"}}\n';
  const waiting = await requestHttp(restart, 'GET', '/agenthub/transcript?from=0', auth);
  assert.equal(waiting.body, files[restored]);
  assert(!waiting.body.includes('Conversation cleared'));

  // The CLI writes the new file (the first turn after /clear): now it is a new conversation.
  files[named] = '{"type":"user","message":{"content":"fresh"}}\n';
  const switched = await requestHttp(restart, 'GET', '/agenthub/transcript?from=0', auth);
  assert.ok(switched.body.indexOf('after convert') < switched.body.indexOf('Conversation cleared'));
  assert.ok(switched.body.indexOf('Conversation cleared') < switched.body.indexOf('fresh'));
});

test('a gap before the hub window protects both stored copies on exit', async () => {
  const put = 'https://example.com/transcript';
  const harness = resumeHarness(turns(1, 10), '{"type":"agenthub_history_trimmed"}\n' + turns(30, 50), { put });
  await tick(); await tick();
  harness.terminals[0].emitExit({ exitCode: 0 });
  await tick(); await tick();
  assert.ok(harness.requests.some(r => r.url.endsWith('/transcript')));
  assert.ok(!harness.requests.some(r => r.url.endsWith('/transcript') && r.options.method === 'PUT'));
  assert.ok(!harness.commands.some(c => c.args.at(-1) === put));
});
