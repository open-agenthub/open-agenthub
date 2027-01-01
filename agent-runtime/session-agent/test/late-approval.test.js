'use strict';

// claude/hooks/late-approval.mjs: an open question of Claude Code after the hub was away (#1089).
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const hooks = path.join(__dirname, '..', '..', 'claude', 'hooks');
const payload = { tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'make release', description: 'Release' } };

// `hub` answers the hub's requests in turn (a number is a status), `open` says what the session agent sees on the screen.
async function rig(t, { hub = [], open = () => ({ current: true, open: true }), screen = true, hold } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-approval-')), calls = [], watches = [];
  let looks = 0;
  // Whatever ended the hook, the page no longer hears that the hub is being asked.
  t.after(() => { if (watches.length) assert.equal(watches.at(-1).waiting, false); });
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', chunk => { text += chunk; }).on('end', async () => {
      const body = text ? JSON.parse(text) : null;
      const reply = (status, value) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      if (request.url === '/agenthub/turn') {
        if (body.event !== 'approval-watch') return reply(200, {});
        watches.push(body);
        if (body.waiting !== undefined) return reply(200, { watch: 1, screen, current: true });
        const state = open(++looks);
        return state ? reply(200, state) : reply(503, {});
      }
      calls.push({ path: request.url, body, launch: request.headers['x-agent-launch'] });
      if (hold && calls.length === 1) await hold();
      const answer = request.url.includes('/expire') ? { decision: 'expired' } : hub.length > 1 ? hub.shift() : hub[0];
      typeof answer === 'number' ? reply(answer, {}) : reply(200, answer);
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${server.address().port}`, AGENTHUB_CALLBACK_TOKEN: 'tok',
    AGENTHUB_PORT: String(server.address().port), AGENTHUB_MODEL_LAUNCH: 'start-1', AGENTHUB_LATE_APPROVAL_UNIT_MS: '5' };
  const start = (args, input = payload, extra = {}) => {
    const child = spawn(process.execPath, [path.join(hooks, 'late-approval.mjs'), ...args], { env: { ...env, ...extra } });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stdin.end(JSON.stringify(input));
    return { child, done: new Promise(done => child.on('close', () => done(out ? JSON.parse(out).hookSpecificOutput.decision : null))) };
  };
  const note = input => start(['--note'], input, { AGENTHUB_LATE_REQUEST: '{"tool":"Bash","nonce":"n-1"}' }).done;
  return { dir, env, calls, watches, start, note, settle: input => start([], input).done };
}

test('a late deny closes the question, and the request is the one of the first hook', async t => {
  const r = await rig(t, { hub: [503, 503, { decision: 'deny' }] });
  await r.note();
  const decision = await r.settle();
  assert.equal(decision.behavior, 'deny');
  assert.match(decision.message, /does not allow/);
  assert.deepEqual(r.calls.map(c => [c.path, c.body.nonce, c.launch]), Array(3).fill(['/permission', 'n-1', 'start-1']));
  // The page hears that the hub is still asked.
  assert.equal(r.watches[0].waiting, true);
});

test('a late allow never answers the question itself: the call is made again', async t => {
  const r = await rig(t, { hub: [{ decision: 'allow' }] });
  await r.note();
  const decision = await r.settle();
  assert.equal(decision.behavior, 'deny');
  assert.match(decision.message, /allows this call.*Repeat exactly/);
  // Auto-approve or a rule needs no decision to be kept.
  assert.ok(!r.calls.some(c => c.path.endsWith('/repeat')));
});

test('what a person allowed is kept for the repeated call, and without that the question stays', async t => {
  for (const repeat of [true, false]) {
    const r = await rig(t, { hub: [{ id: 'req-1' }, { decision: 'pending' }, { decision: 'allow' }, { repeat }] });
    await r.note();
    assert.equal((await r.settle())?.behavior, repeat ? 'deny' : undefined);
    assert.deepEqual(r.calls.map(c => c.path), ['/permission', '/permission/req-1', '/permission/req-1', '/permission/req-1/repeat']);
    assert.ok(r.watches.some(w => w.waiting === false), 'filed at the hub, so it is an ordinary question now');
  }
});

test('the person answers first: nothing is settled, nothing is kept, and the hub hears who it was', async t => {
  const result = '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"ok"}]}}\n';
  const seen = { current: true, open: true };
  for (const [name, options, expire] of [
    ['no question on the screen any more', { open: n => n < 3 ? seen : { current: true, open: false } }, '?answeredInSession=true'],
    // The next question is on the screen, and looks the same.
    ['the call has a result', { open: () => seen, result: true }, '?answeredInSession=true'],
    // Nobody can say who ended this one.
    ['the turn is over', { open: n => n < 3 ? seen : { current: false, open: true } }, '']
  ]) {
    const r = await rig(t, { hub: [{ id: 'req-1' }, { decision: 'pending' }], ...options });
    const transcript = path.join(r.dir, 'transcript.jsonl');
    fs.writeFileSync(transcript, '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_1"}]}}\n' + result.replaceAll('toolu_1', 'toolu_0'));
    await r.note();
    const done = r.settle({ ...payload, tool_use_id: undefined, transcript_path: transcript });
    while (r.calls.length < 3) await new Promise(next => setTimeout(next, 5));
    // Written in two parts, as a reader can find it.
    if (options.result) { fs.appendFileSync(transcript, result.slice(0, 60)); await new Promise(next => setTimeout(next, 40)); fs.appendFileSync(transcript, result.slice(60)); }
    assert.equal(await done, null, name);
    assert.ok(!r.calls.some(c => c.path.endsWith('/repeat')), name);
    assert.equal(r.calls.at(-1).path, '/permission/req-1/expire' + expire, name);
  }
});

test('an allow that meets an answered question is not kept', async t => {
  const r = await rig(t, { hub: [{ id: 'req-1' }, { decision: 'allow' }], open: n => ({ current: true, open: n < 3 }) });
  await r.note();
  assert.equal(await r.settle(), null);
  assert.ok(!r.calls.some(c => c.path.endsWith('/repeat')));
});

test('a question hidden for a moment is still open', async t => {
  const r = await rig(t, { hub: [503, 503, 503, { decision: 'deny' }], open: n => n % 3 ? { current: true, open: n % 3 === 1 } : null });
  await r.note();
  assert.equal((await r.settle()).behavior, 'deny');
});

test('a question with another cause is left alone', async t => {
  const r = await rig(t, { hub: [{ decision: 'allow' }] });
  assert.equal(await r.settle(), null);
  await r.note({ tool_name: 'Bash', tool_input: { command: 'something else' } });
  assert.equal(await r.settle(), null);
  assert.equal(r.calls.length, 0);
  // The page is not told that anybody asks the hub.
  assert.deepEqual(r.watches, []);
});

test('each note is taken once, and a refusing hub or a session without a screen ends it', async t => {
  const r = await rig(t, { hub: [401] });
  await r.note();
  assert.deepEqual(await Promise.all([r.settle(), r.settle()]), [null, null]);
  assert.equal(r.calls.length, 1);
  const chat = await rig(t, { hub: [{ decision: 'deny' }], screen: false });
  await chat.note();
  assert.equal(await chat.settle(), null);
  assert.equal(chat.calls.length, 0);
  // An answer the hook does not know leaves the question alone, too.
  const odd = await rig(t, { hub: [{ decision: 'later' }] });
  await odd.note();
  assert.equal(await odd.settle(), null);
});

test('a call is closed twice at most, unless it went through in between', async t => {
  const r = await rig(t, { hub: [{ decision: 'allow' }] });
  for (const behavior of ['deny', 'deny', undefined]) {
    await r.note();
    assert.equal((await r.settle())?.behavior, behavior);
  }
  await r.start(['--done']).done;
  await r.note();
  assert.equal((await r.settle()).behavior, 'deny');
});

test('a silent session agent says nothing about the question, so the hook goes on', async t => {
  const r = await rig(t, { hub: [{ id: 'req-1' }, ...Array(8).fill({ decision: 'pending' }), { decision: 'deny' }], open: n => n === 1 ? { current: true, open: true } : null });
  await r.note();
  assert.equal((await r.settle()).behavior, 'deny');
  assert.ok(!r.calls.some(c => c.path.includes('/expire')));
});

test('ended from outside, it names the person only when the call has a result', async t => {
  for (const refused of [true, false]) {
    const r = await rig(t, { hub: [{ id: 'req-1' }, { decision: 'pending' }] });
    const transcript = path.join(r.dir, 'transcript.jsonl');
    fs.writeFileSync(transcript, '{}\n');
    await r.note();
    const { child, done } = r.start([], { ...payload, tool_use_id: undefined, transcript_path: transcript });
    while (r.calls.length < 2) await new Promise(next => setTimeout(next, 5));
    child.kill('SIGTERM');
    // Claude Code writes the refusal after it has ended the hook.
    if (refused) setTimeout(() => fs.appendFileSync(transcript, '{"message":{"content":[{"type":"tool_result","tool_use_id":"toolu_1","is_error":true}]}}\n'), 150);
    assert.equal(await done, null);
    assert.equal(r.calls.at(-1).path, '/permission/req-1/expire' + (refused ? '?answeredInSession=true' : ''));
  }
});

test('once it is told to end, it asks nothing, closes nothing and only takes its request back', async t => {
  for (const last of [404, { decision: 'deny' }, { decision: 'allow' }]) {
    const r = await rig(t, { hub: [{ id: 'req-1' }, { decision: 'pending' }, last] });
    await r.note();
    const { child, done } = r.start([]);
    while (r.calls.length < 2) await new Promise(next => setTimeout(next, 2));
    child.kill('SIGTERM');
    assert.equal(await done, null);
    const after = r.calls.slice(2).map(c => c.path);
    assert.equal(after.filter(p => p === '/permission/req-1/expire').length, 1);
    assert.equal(after.at(-1), '/permission/req-1/expire');
    assert.ok(after.length <= 2, 'at most the question that was on its way: ' + after);
  }
});

test('a request on its way when it has to end is taken back as well', async t => {
  let release;
  const r = await rig(t, { hub: [{ id: 'req-1' }], hold: () => new Promise(next => { release = next; }) });
  await r.note();
  const { child, done } = r.start([]);
  while (!release) await new Promise(next => setTimeout(next, 5));
  child.kill('SIGTERM');
  await new Promise(next => setTimeout(next, 50));
  release();
  assert.equal(await done, null);
  assert.deepEqual(r.calls.map(c => c.path), ['/permission', '/permission/req-1/expire']);
});

test('"still trying" ends with the first answer after an outage, also after a second one', async t => {
  const r = await rig(t, { hub: [503, { id: 'req-1' }, 503, { decision: 'pending' }, { decision: 'pending' }, { decision: 'deny' }] });
  await r.note();
  await r.settle();
  assert.deepEqual(r.watches.filter(w => w.waiting !== undefined).map(w => w.waiting), [true, true, false, true, false, false]);
});

test('identical calls made at once are separate calls', async t => {
  const r = await rig(t, { hub: [{ decision: 'allow' }] });
  await Promise.all([1, 2, 3].map(() => r.note()));
  assert.deepEqual((await Promise.all([1, 2, 3].map(() => r.settle()))).map(d => d?.behavior), ['deny', 'deny', 'deny']);
  await r.note();
  assert.equal(await r.settle(), null);
});

test('the first hook leaves a note only when the hub did not answer', async t => {
  const notes = dir => { try { return fs.readdirSync(path.join(dir, 'agenthub-late-approvals')).filter(f => f.endsWith('.note')); } catch { return []; } };
  const first = async (r, extra) => {
    const child = spawn('bash', [path.join(hooks, 'pretooluse-hook.sh')], { env: { ...r.env, AGENTHUB_MODE: 'interactive', AGENTHUB_AUTO_APPROVE: '1', AGENTHUB_PERMISSION_RETRY_SECONDS: '0', ...extra } });
    child.stdin.end(JSON.stringify(payload));
    child.stdout.resume();
    await new Promise(done => child.on('close', done));
  };
  const away = await rig(t, { hub: [503, { decision: 'deny' }] });
  await first(away);
  assert.equal(notes(away.dir).length, 1);
  assert.equal((await away.settle()).behavior, 'deny');
  const [before, after] = away.calls.map(c => c.body);
  assert.deepEqual(after, before);
  assert.match(before.inputHash, /^[0-9a-f]{64}$/);
  for (const [hub, extra] of [[[401], {}], [[{ decision: 'ask' }], {}], [[503], { AGENTHUB_MODE: 'autonomous' }]]) {
    const r = await rig(t, { hub });
    await first(r, extra);
    assert.deepEqual(notes(r.dir), []);
  }
});
