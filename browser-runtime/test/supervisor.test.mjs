import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';

import {
  BrowserSupervisor,
  COOKIE_STATE_VERSION,
  decodeCookieState,
  encodeCookieState,
} from '../supervisor.mjs';
import * as supervisorModule from '../supervisor.mjs';

const validCookie = {
  name: 'session', value: 'secret', domain: '.example.test', path: '/',
  expires: 2_000_000_000, httpOnly: true, secure: true, sameSite: 'Lax',
};

test('cookie state accepts only valid browser cookies and filters unknown fields', () => {
  const raw = JSON.stringify({ version: COOKIE_STATE_VERSION, cookies: [
    { ...validCookie, ignored: 'value' },
    { ...validCookie, name: '', value: 'invalid' },
    { ...validCookie, sameSite: 'Invalid' }, null,
  ] });
  assert.deepEqual(decodeCookieState(Buffer.from(raw), 1_048_576), [{ ...validCookie }]);
});

test('cookie state rejects payloads over the configured cap', () => {
  assert.deepEqual(decodeCookieState(Buffer.alloc(1_048_577, 0x20), 1_048_576), []);
  assert.throws(() => encodeCookieState([{ ...validCookie, value: 'x'.repeat(1_048_576) }], 1_048_576), /cookie state exceeds/i);
});

test('viewport validation accepts supported integer dimensions and rejects invalid bounds', () => {
  assert.deepEqual(supervisorModule.validateViewport({ width: 800, height: 600 }), { width: 800, height: 600 });
  assert.deepEqual(supervisorModule.validateViewport({ width: 480, height: 320 }), { width: 480, height: 320 });
  assert.deepEqual(supervisorModule.validateViewport({ width: 2560, height: 1600 }), { width: 2560, height: 1600 });
  for (const value of [
    { width: 479, height: 600 },
    { width: 800, height: 319 },
    { width: 2561, height: 600 },
    { width: 800, height: 1601 },
    { width: 800.5, height: 600 },
  ]) assert.throws(() => supervisorModule.validateViewport(value), /viewport/i);
});

test('viewport resize changes X display before matching the Chromium window', async () => {
  const events = [];
  const cdp = {
    async send(method, params) {
      events.push(['cdp', method, params]);
      return method === 'Browser.getWindowForTarget' ? { windowId: 7 } : {};
    },
    async detach() { events.push(['detach']); },
  };
  const context = {
    pages: () => [{ id: 'page-1' }],
    async newCDPSession() { return cdp; },
  };
  const supervisor = makeSupervisor({
    context,
    execFile: async (command, args) => { events.push([command, args]); },
  });

  await supervisor.resizeViewport(800, 600);

  assert.deepEqual(events, [
    ['xrandr', ['--display', ':99', '--fb', '800x600']],
    ['cdp', 'Browser.getWindowForTarget', undefined],
    ['cdp', 'Browser.setWindowBounds', {
      windowId: 7,
      bounds: { left: 0, top: 0, width: 800, height: 600, windowState: 'normal' },
    }],
    ['detach'],
  ]);
});

test('viewport resize accepts an XRandR error only when the framebuffer already matches', async () => {
  const calls = [];
  const context = {
    pages: () => [{}],
    async newCDPSession() {
      return {
        async send(method) {
          calls.push(method);
          return method === 'Browser.getWindowForTarget' ? { windowId: 4 } : {};
        },
        async detach() {},
      };
    },
  };
  const supervisor = makeSupervisor({
    context,
    execFile: async (command, args) => {
      if (args.includes('--fb')) throw new Error('output mode is larger than framebuffer');
      assert.deepEqual(args, ['--display', ':99', '--current']);
      return { stdout: 'Screen 0: minimum 1 x 1, current 800 x 700, maximum 1440 x 900' };
    },
  });

  await supervisor.resizeViewport(800, 700);

  assert.deepEqual(calls, ['Browser.getWindowForTarget', 'Browser.setWindowBounds']);
});

test('viewport resize retries Chromium while it processes the XRandR change', async () => {
  const sleeps = [];
  let boundsAttempts = 0;
  let sessionCreates = 0;
  const context = {
    pages: () => [{}],
    async newCDPSession() {
      sessionCreates += 1;
      if (sessionCreates <= 6) throw new Error('X server resize is still settling');
      return {
        async send(method) {
          if (method === 'Browser.getWindowForTarget') return { windowId: sessionCreates };
          boundsAttempts += 1;
          return {};
        },
        async detach() {},
      };
    },
  };
  const supervisor = makeSupervisor({
    context,
    execFile: async () => {},
    sleep: async milliseconds => { sleeps.push(milliseconds); },
  });

  await supervisor.resizeViewport(800, 600);

  assert.equal(boundsAttempts, 1);
  assert.equal(sessionCreates, 7);
  assert.deepEqual(sleeps, [100, 100, 100, 100, 100, 100]);
});
test('failed X resize skips CDP and does not poison a later viewport resize', async () => {
  const events = [];
  let attempt = 0;
  const context = {
    pages: () => [{}],
    async newCDPSession() {
      return {
        async send(method) {
          events.push(method);
          return method === 'Browser.getWindowForTarget' ? { windowId: 3 } : {};
        },
        async detach() {},
      };
    },
  };
  const supervisor = makeSupervisor({
    context,
    execFile: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('xrandr failed');
    },
  });

  await assert.rejects(() => supervisor.resizeViewport(800, 600), /xrandr failed/);
  assert.deepEqual(events, []);
  await supervisor.resizeViewport(900, 700);
  assert.deepEqual(events, ['Browser.getWindowForTarget', 'Browser.setWindowBounds']);
});

test('viewport HTTP handler accepts valid dimensions and rejects malformed input', async () => {
  const calls = [];
  const supervisor = makeSupervisor();
  supervisor.resizeViewport = async (width, height) => { calls.push({ width, height }); };

  assert.equal((await invokeViewport(supervisor, JSON.stringify({ width: 800, height: 600 }))).status, 204);
  assert.deepEqual(calls, [{ width: 800, height: 600 }]);
  assert.equal((await invokeViewport(supervisor, JSON.stringify({ width: 200, height: 600 }))).status, 400);
  assert.equal((await invokeViewport(supervisor, '{broken')).status, 400);
  assert.equal((await invokeViewport(supervisor, 'x'.repeat(1025))).status, 400);
});

test('viewport HTTP handler reports runtime failures without terminating the server', async () => {
  const supervisor = makeSupervisor();
  let calls = 0;
  supervisor.resizeViewport = async () => {
    calls += 1;
    if (calls === 1) throw new Error('resize failed');
  };

  assert.equal((await invokeViewport(supervisor, JSON.stringify({ width: 800, height: 600 }))).status, 500);
  assert.equal((await invokeViewport(supervisor, JSON.stringify({ width: 900, height: 700 }))).status, 204);
});

const maintenancePage = () => new Response('<html>maintenance</html>', { status: 200 });
let outage = 0;
for (const [name, answers] of [
  ['an HTML page with status 200', { get: maintenancePage }],
  ['an error followed by an HTML page', { get: () => outage++ < 3 ? new Response(null, { status: 503 }) : maintenancePage() }],
  ['broken JSON', { get: () => new Response('{broken') }],
  ['an empty body', { get: () => new Response('') }],
  ['an unknown version', { get: () => jsonResponse({ version: 99, cookies: [] }) }],
  ['no usable cookie in the list', { get: () => storedCookies([{ name: 'session' }]) }],
  ['more than the size limit', { get: () => new Response('x'.repeat(2_000)) }],
  ['a declared length over the limit', { get: () => new Response('{}', { headers: { 'Content-Length': '2000' } }) }],
  ['an HTML page instead of the state URLs', { urls: maintenancePage }],
]) test(`what could not be read is never replaced: ${name}`, async () => {
  const store = cookieStore(answers);
  const context = fakeContext([validCookie]);
  const supervisor = makeSupervisor({ context, fetch: store.fetch, sleep: async () => {}, maxBytes: 1_000 });
  assert.equal(await supervisor.restore(), false);
  assert.equal(context.addCookiesCalls.length, 0);
  assert.equal(store.requests.filter(request => request.url.endsWith('/state-urls')).length, 4);
  store.recover();
  assert.equal(await supervisor.checkpoint(), false);
  await supervisor.shutdown();
  assert.deepEqual(store.puts, []);
});

test('restore sends the lease token to the hub only', async () => {
  const store = cookieStore({ get: () => new Response(null, { status: 404 }) });
  await makeSupervisor({ context: fakeContext(), fetch: store.fetch }).restore();
  assert.equal(store.requests[0].options.headers['X-Browser-Token'], 'lease-secret');
  assert.ok(!store.requests[0].url.includes('lease-secret'));
  assert.equal(store.requests[1].options.headers, undefined);
});

for (const [name, answers] of [
  ['storage answers with an error', { get: () => new Response(null, { status: 503 }) }],
  ['storage refuses access', { get: () => new Response(null, { status: 403 }) }],
  ['storage is unreachable', { get: () => { throw new Error('connect ECONNREFUSED'); } }],
  ['the hub is unreachable', { urls: () => { throw new Error('connect ECONNREFUSED'); } }],
  ['the hub answers with an error', { urls: () => new Response(null, { status: 502 }) }],
]) test(`stored cookies are kept when ${name} during the restore`, async () => {
  const store = cookieStore(answers);
  const supervisor = makeSupervisor({ context: fakeContext([]), fetch: store.fetch, sleep: async () => {} });
  assert.equal(await supervisor.restore(), false);
  // Everything works again by the time of the checkpoints.
  store.recover();
  assert.equal(await supervisor.checkpoint(), false);
  await supervisor.shutdown();
  assert.deepEqual(store.puts, []);
});

test('a restore that succeeds on a later attempt restores and saves', async () => {
  let failures = 2;
  const store = cookieStore({ get: () => failures-- > 0 ? new Response(null, { status: 503 }) : storedCookies([validCookie]) });
  const context = fakeContext([validCookie]);
  const delays = [];
  const supervisor = makeSupervisor({ context, fetch: store.fetch, sleep: async delay => { delays.push(delay); } });
  assert.equal(await supervisor.restore(), true);
  assert.deepEqual(delays, [1_000, 2_000]);
  assert.deepEqual(context.addCookiesCalls, [[validCookie]]);
  assert.equal(await supervisor.checkpoint(), true);
  assert.equal(store.puts.length, 1);
});

test('an empty store and a hub without object storage are answered at once', async () => {
  const sleep = async () => assert.fail('no retry expected');
  const empty = cookieStore({ get: () => new Response(null, { status: 404 }) });
  const supervisor = makeSupervisor({ context: fakeContext([validCookie]), fetch: empty.fetch, sleep });
  assert.equal(await supervisor.restore(), false);
  assert.equal(await supervisor.checkpoint(), true);
  const none = cookieStore({ urls: () => jsonResponse({ getUrl: '', putUrl: '' }) });
  const without = makeSupervisor({ context: fakeContext(), fetch: none.fetch, sleep });
  assert.equal(await without.restore(), false);
  assert.equal(none.gets, 0);
  // The hub got object storage later. What is stored there was never read.
  none.recover();
  assert.equal(await without.checkpoint(), false);
});

test('a restore that never answers ends within its budget, stops reading and saves nothing', async () => {
  // Headers arrive, the body never ends. The signal is what ends it in a real fetch.
  let signal;
  const store = cookieStore({ get: () => new Response(new ReadableStream({})) });
  const supervisor = makeSupervisor({ context: fakeContext([]), restoreBudgetMs: 50, fetch: (url, options) => {
    if (url.endsWith('/get')) signal = options.signal;
    return store.fetch(url, options);
  } });
  assert.equal(await supervisor.restore(), false);
  assert.equal(signal.aborted, true);
  store.recover();
  assert.equal(await supervisor.checkpoint(), false);
  assert.deepEqual(store.puts, []);
});

test('an answer after the time limit adds no cookies', async () => {
  let answer;
  const store = cookieStore({ get: () => new Promise(resolve => { answer = resolve; }) });
  const context = fakeContext([]);
  const supervisor = makeSupervisor({ context, fetch: store.fetch, restoreBudgetMs: 30 });
  assert.equal(await supervisor.restore(), false);
  answer(storedCookies([validCookie]));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(context.addCookiesCalls, []);
  assert.equal(await supervisor.checkpoint(), false);
});

test('a wait between two attempts ends at the time limit', async () => {
  const store = cookieStore({ get: () => new Response(null, { status: 503 }) });
  const supervisor = makeSupervisor({ context: fakeContext([]), fetch: store.fetch, restoreBudgetMs: 1_050, sleep: () => new Promise(() => {}) });
  const started = Date.now();
  assert.equal(await supervisor.restore(), false);
  assert.ok(Date.now() - started < 3_000);
  assert.equal(store.gets, 1);
});

test('a cookie call under way is waited for past the time limit, and no further one is sent', async () => {
  const store = cookieStore({ get: () => storedCookies([{ ...validCookie, name: 'a' }, { ...validCookie, name: 'b' }]) });
  const calls = [];
  let finished = 0;
  const context = { cookies: async () => [], async addCookies(cookies) {
    calls.push(cookies.map(cookie => cookie.name));
    if (cookies.length > 1) throw new Error('Invalid cookie fields');
    await new Promise(resolve => setTimeout(resolve, 80));
    finished += 1;
  } };
  const supervisor = makeSupervisor({ context, fetch: store.fetch, restoreBudgetMs: 30 });
  assert.equal(await supervisor.restore(), false);
  assert.equal(finished, 1);
  assert.deepEqual(calls, [['a', 'b'], ['a']]);
  assert.equal(await supervisor.checkpoint(), false);
  assert.deepEqual(store.puts, []);
});

test('a browser whose cookie call never returns is not reported ready', async () => {
  const store = cookieStore();
  const context = { ...startContext(), addCookies: () => new Promise(() => {}) };
  const supervisor = startSupervisor(context, store, { restoreBudgetMs: 20, addCookiesSettleMs: 20 });
  await assert.rejects(supervisor.start(), /did not finish a cookie call/);
  assert.equal(supervisor.healthServer, null);
  await supervisor.shutdown();
  assert.deepEqual(store.puts, []);
});

test('the restore gets only what Chromium left of the start budget', async () => {
  const store = cookieStore({ get: () => new Promise(() => {}) });
  let connectTimeout;
  const supervisor = startSupervisor(startContext(), store, { startBudgetMs: 400, restoreBudgetMs: 10_000,
    connect: async (_, timeout) => {
      connectTimeout = timeout;
      await new Promise(resolve => setTimeout(resolve, 250));
      return { contexts: () => [startContext()], close: async () => {} };
    } });
  const started = Date.now();
  await supervisor.start();
  try {
    assert.ok(connectTimeout > 0 && connectTimeout <= 400);
    assert.ok(Date.now() - started < 2_000, 'the restore took its own budget on top');
    assert.ok(supervisor.healthServer.listening);
    assert.equal(supervisor.mayCheckpoint, false);
  } finally { await supervisor.shutdown(); }
  assert.deepEqual(store.puts, []);
});

test('a start budget already used up skips the restore and saves nothing', async () => {
  const store = cookieStore();
  const supervisor = makeSupervisor({ context: fakeContext([]), fetch: store.fetch });
  assert.equal(await supervisor.restore(-5), false);
  assert.deepEqual(store.requests, []);
  assert.equal(await supervisor.checkpoint(), false);
});

test('stored cookies are kept when the browser refuses every one of them', async () => {
  const store = cookieStore({ get: () => storedCookies([validCookie, { ...validCookie, name: 'other' }]) });
  const supervisor = makeSupervisor({ fetch: store.fetch, context: {
    addCookies: async () => { throw new Error('Invalid cookie fields'); }, cookies: async () => [],
  } });
  assert.equal(await supervisor.restore(), false);
  assert.equal(await supervisor.checkpoint(), false);
  await supervisor.shutdown();
  assert.deepEqual(store.puts, []);
});

test('log lines hold categories and counts, never an error message or cookie data', async () => {
  const marker = 'synthetic-marker';
  const failure = () => { throw new Error(`failure ${marker}`); };
  const lines = [];
  const warn = console.warn;
  console.warn = (...parts) => lines.push(parts.join(' '));
  try {
    const partly = cookieStore({ get: () => storedCookies([{ ...validCookie, value: marker }, validCookie]) });
    const some = makeSupervisor({ fetch: partly.fetch, context: {
      addCookies: async cookies => { if (cookies.some(cookie => cookie.value === marker)) failure(); }, cookies: failure,
    } });
    assert.equal(await some.restore(), true);
    assert.equal(await some.checkpoint(), false);
    for (const answers of [{ urls: failure }, { get: failure }, { get: () => new Response(marker) },
      { get: () => { throw Object.assign(new TypeError(`fetch failed ${marker}`), { cause: { code: 'ECONNREFUSED' } }); } }])
      await makeSupervisor({ context: fakeContext(), fetch: cookieStore(answers).fetch, sleep: async () => {} }).restore();
    await makeSupervisor({ context: { addCookies: async () => failure() }, fetch: partly.fetch }).restore();
  } finally { console.warn = warn; }
  assert.ok(lines.length > 5);
  assert.deepEqual(lines.filter(line => line.includes(marker) || line.includes('failure')), []);
  assert.ok(lines.some(line => line.endsWith('1 of 2 stored cookies refused')));
  assert.ok(lines.some(line => line.endsWith('all 2 stored cookies refused')));
  assert.ok(lines.some(line => line.endsWith(': ECONNREFUSED')));
});

test('a checkpoint before the restore has finished saves nothing', async () => {
  let answer;
  const store = cookieStore({ get: () => new Promise(resolve => { answer = resolve; }) });
  const supervisor = makeSupervisor({ context: fakeContext([]), fetch: store.fetch });
  assert.equal(await supervisor.checkpoint(), false);
  const restoring = supervisor.restore();
  while (!answer) await new Promise(resolve => setImmediate(resolve));
  assert.equal(await supervisor.checkpoint(), false);
  answer(storedCookies([validCookie]));
  assert.equal(await restoring, true);
  assert.deepEqual(store.puts, []);
});

test('one stored cookie the browser refuses does not lose the others', async () => {
  const bad = { ...validCookie, name: 'bad' };
  const store = cookieStore({ get: () => storedCookies([bad, validCookie]) });
  const context = fakeContext([validCookie]);
  const added = [];
  context.addCookies = async cookies => {
    if (cookies.some(cookie => cookie.name === 'bad')) throw new Error('Invalid cookie fields');
    added.push(...cookies);
  };
  const supervisor = makeSupervisor({ context, fetch: store.fetch });
  assert.equal(await supervisor.restore(), true);
  assert.deepEqual(added, [validCookie]);
  assert.equal(await supervisor.checkpoint(), true);
});

test('stored cookies are kept when the browser does not answer during the restore', async () => {
  const store = cookieStore({ get: () => storedCookies([validCookie]) });
  const gone = async () => { throw new Error('Target closed'); };
  const supervisor = makeSupervisor({ context: { addCookies: gone, cookies: gone }, fetch: store.fetch, sleep: async () => {} });
  assert.equal(await supervisor.restore(), false);
  supervisor.context = fakeContext([]);
  assert.equal(await supervisor.checkpoint(), false);
  assert.deepEqual(store.puts, []);
});

test('checkpoint places lease token only on callback and uploads no credentials', async () => {
  const context = fakeContext([validCookie]);
  const requests = [];
  const supervisor = makeSupervisor({ context, fetch: async (url, options = {}) => {
    requests.push({ url, options });
    if (url.endsWith('/state-urls')) return jsonResponse({ getUrl: 'https://store.test/get', putUrl: 'https://store.test/put' });
    return new Response(null, { status: 200 });
  } });
  supervisor.mayCheckpoint = true;
  assert.equal(await supervisor.checkpoint(), true);
  assert.equal(requests[0].options.headers['X-Browser-Token'], 'lease-secret');
  assert.ok(!requests[0].url.includes('lease-secret'));
  assert.equal(requests[1].url, 'https://store.test/put');
  assert.equal(requests[1].options.method, 'PUT');
  assert.equal(requests[1].options.headers['Content-Type'], 'application/json');
  assert.equal(requests[1].options.headers['X-Browser-Token'], undefined);
  assert.deepEqual(JSON.parse(requests[1].options.body), { version: COOKIE_STATE_VERSION, cookies: [validCookie] });
});

test('checkpoint calls are serialized so the final cookie state wins', async () => {
  let cookieRead = 0;
  let releaseFirst;
  const firstPut = new Promise(resolve => { releaseFirst = resolve; });
  const uploads = [];
  const context = { async cookies() {
    cookieRead += 1;
    return [{ ...validCookie, value: cookieRead === 1 ? 'old' : 'new' }];
  } };
  const supervisor = makeSupervisor({ context, fetch: async (url, options = {}) => {
    if (url.endsWith('/state-urls')) return jsonResponse({ getUrl: '', putUrl: 'https://store.test/put' });
    uploads.push(JSON.parse(options.body).cookies[0].value);
    if (uploads.length === 1) await firstPut;
    return new Response(null, { status: 200 });
  } });

  supervisor.mayCheckpoint = true;
  const periodic = supervisor.checkpoint();
  await new Promise(resolve => setImmediate(resolve));
  const final = supervisor.checkpoint();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(uploads, ['old']);
  releaseFirst();
  await Promise.all([periodic, final]);
  assert.deepEqual(uploads, ['old', 'new']);
});
test('entrypoint provisions the largest accepted viewport as Xvfb maximum', async () => {
  const entrypoint = await readFile(new URL('../entrypoint.sh', import.meta.url), 'utf8');
  assert.match(entrypoint, /AGENTHUB_BROWSER_SCREEN:-2560x1600/);
});

test('entrypoint keeps Chromium alive for the full final-checkpoint budget', async () => {
  const entrypoint = await readFile(new URL('../entrypoint.sh', import.meta.url), 'utf8');
  assert.match(entrypoint, /attempts" -lt 47/);
});
test('shutdown stops periodic work, checkpoints once, disconnects, and is idempotent', async () => {
  const events = [];
  const supervisor = makeSupervisor({ context: fakeContext(), fetch: async () => new Response(null, { status: 404 }) });
  supervisor.timer = { fake: true };
  supervisor.clearInterval = timer => events.push(['clear', timer]);
  supervisor.checkpoint = async () => { events.push(['checkpoint']); return true; };
  supervisor.browser = { close: async () => events.push(['close']) };
  await supervisor.shutdown();
  await supervisor.shutdown();
  assert.deepEqual(events, [['clear', { fake: true }], ['checkpoint'], ['close']]);
});


test('clipboard paste inserts text into the focused page, not a background tab', async () => {
  const { context, events } = clipboardContext([
    { id: 'background', frames: [{ focused: false, visible: false, text: '' }] },
    { id: 'visible', frames: [{ focused: true, visible: true, text: '' }, { focused: false, visible: true, text: '' }] },
  ]);
  const supervisor = makeSupervisor({ context });

  await supervisor.paste('hello\nworld');

  assert.deepEqual(events, [
    ['session', 'visible'], ['visible', 'Input.insertText', { text: 'hello\nworld' }], ['detach', 'visible'],
  ]);
});

test('clipboard targeting switches emulated focus off on every page before reading it (#740)', async () => {
  const { context, focus } = clipboardContext([
    { id: 'background', frames: [{ focused: false, visible: false, text: '' }] },
    { id: 'visible', frames: [{ focused: true, visible: true, text: '' }] },
  ]);
  await makeSupervisor({ context }).paste('x');
  assert.deepEqual(focus, [['background', false], ['read', 'background'], ['visible', false], ['read', 'visible']]);
});

test('with no page focused, clipboard targeting takes the tab Chromium lists as most recently active (#740)', async () => {
  // A Playwright 1.66 client keeps every tab 'visible', so visibility alone would pick the first.
  const { context, events } = clipboardContext([
    { id: 'blank', frames: [{ focused: false, visible: true, text: '' }] },
    { id: 'viewed', frames: [{ focused: false, visible: true, text: '' }] },
  ]);
  const requested = [];
  const fetch = async url => { requested.push(url); return jsonResponse([
    { type: 'service_worker', id: 'target-sw' }, { type: 'page', id: 'target-viewed' }, { type: 'page', id: 'target-blank' }]); };
  await makeSupervisor({ context, fetch, cdpUrl: 'http://127.0.0.1:9223' }).paste('x');
  assert.deepEqual(requested, ['http://127.0.0.1:9223/json/list']);
  assert.deepEqual(events, [['session', 'viewed'], ['viewed', 'Input.insertText', { text: 'x' }], ['detach', 'viewed']]);
});

test('with no page focused and no target list, clipboard targeting keeps to the visible tab', async () => {
  const { context, events } = clipboardContext([
    { id: 'hidden', frames: [{ focused: false, visible: false, text: '' }] },
    { id: 'shown', frames: [{ focused: false, visible: true, text: '' }] },
  ]);
  await makeSupervisor({ context, fetch: async () => new Response('', { status: 500 }) }).paste('x');
  assert.deepEqual(events[0], ['session', 'shown']);
});

test('clipboard targeting still reads a page whose emulation cannot be switched off', async () => {
  const { context, events } = clipboardContext([{ id: 'page', frames: [{ focused: true, visible: true, text: '' }] }]);
  const newCDPSession = context.newCDPSession;
  let first = true;
  context.newCDPSession = async page => {
    if (first) { first = false; throw new Error('Target closed'); }
    return newCDPSession(page);
  };
  await makeSupervisor({ context }).paste('x');
  assert.deepEqual(events, [['session', 'page'], ['page', 'Input.insertText', { text: 'x' }], ['detach', 'page']]);
});

test('clipboard paste falls back to the visible tab when no frame reports focus', async () => {
  const { context, events } = clipboardContext([
    { id: 'hidden', frames: [{ focused: false, visible: false, text: '' }] },
    { id: 'shown', frames: [{ focused: false, visible: true, text: '' }] },
  ]);
  await makeSupervisor({ context }).paste('x');
  assert.deepEqual(events[0], ['session', 'shown']);
});

test('clipboard copy reads the focused frame before Chromium runs its copy or cut command', async () => {
  const { context, events } = clipboardContext([
    { id: 'page', frames: [{ focused: false, visible: true, text: 'outer' }, { focused: true, visible: true, text: 'inner' }] },
  ]);
  const supervisor = makeSupervisor({ context });

  assert.equal(await supervisor.copy(false), 'inner');
  assert.equal(await supervisor.copy(true), 'inner');

  const commands = events.filter(event => event[1] === 'Input.dispatchKeyEvent').map(event => [event[2].type, event[2].commands, event[2].key, event[2].modifiers]);
  assert.deepEqual(commands, [
    ['rawKeyDown', ['copy'], 'c', 2], ['keyUp', undefined, 'c', 2],
    ['rawKeyDown', ['cut'], 'x', 2], ['keyUp', undefined, 'x', 2],
  ]);
});

test('clipboard copy with nothing selected leaves the page untouched', async () => {
  const { context, events } = clipboardContext([{ id: 'page', frames: [{ focused: true, visible: true, text: '' }] }]);
  assert.equal(await makeSupervisor({ context }).copy(true), '');
  assert.deepEqual(events, []);
});

test('clipboard HTTP handler validates input and keeps clipboard text out of logs', async () => {
  const supervisor = makeSupervisor();
  const pasted = [];
  supervisor.paste = async text => { pasted.push(text); };
  supervisor.copy = async cut => (cut ? 'cut text' : 'copied text');

  assert.equal((await invokeClipboard(supervisor, '/clipboard/paste', JSON.stringify({ text: 'p' }))).status, 204);
  assert.deepEqual(pasted, ['p']);
  assert.equal((await invokeClipboard(supervisor, '/clipboard/paste', JSON.stringify({}))).status, 400);
  assert.equal((await invokeClipboard(supervisor, '/clipboard/paste', '{broken')).status, 400);
  assert.equal((await invokeClipboard(supervisor, '/clipboard/paste',
    JSON.stringify({ text: 'x'.repeat(supervisorModule.MAX_CLIPBOARD_CHARS + 1) }))).status, 413);

  const copied = await invokeClipboard(supervisor, '/clipboard/copy', JSON.stringify({ cut: true }));
  assert.equal(copied.status, 200);
  assert.equal(copied.headers['Cache-Control'], 'no-store');
  assert.deepEqual(JSON.parse(copied.body), { text: 'cut text' });

  const warnings = [];
  const warn = console.warn;
  console.warn = message => warnings.push(message);
  try {
    supervisor.paste = async () => { throw new Error('CDP closed'); };
    assert.equal((await invokeClipboard(supervisor, '/clipboard/paste', JSON.stringify({ text: 'very private' }))).status, 500);
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes('very private'));
});

test('frame selection reads input ranges, document selections and never a password', () => {
  const previous = globalThis.document;
  const doc = active => ({
    activeElement: active, hasFocus: () => true, visibilityState: 'visible',
    getSelection: () => ({ toString: () => 'page text' }),
  });
  try {
    globalThis.document = doc({ tagName: 'INPUT', type: 'text', value: 'alpha beta', selectionStart: 6, selectionEnd: 10 });
    assert.deepEqual(supervisorModule.readFrameSelection(), { focused: true, visible: true, text: 'beta' });
    globalThis.document = doc({ tagName: 'INPUT', type: 'password', value: 'secret', selectionStart: 0, selectionEnd: 6 });
    assert.equal(supervisorModule.readFrameSelection().text, '');
    globalThis.document = doc({ tagName: 'BODY' });
    assert.equal(supervisorModule.readFrameSelection().text, 'page text');
    globalThis.document = doc({ tagName: 'IFRAME' });
    assert.equal(supervisorModule.readFrameSelection().focused, false);
  } finally {
    globalThis.document = previous;
  }
});

async function invokeViewport(supervisor, body) {
  const request = Readable.from([Buffer.from(body)]);
  request.method = 'PUT';
  request.url = '/viewport';
  const response = {
    status: 0,
    writeHead(status) { this.status = status; },
    end() {},
  };
  await supervisor.handleRequest(request, response);
  return response;
}

function makeSupervisor(overrides = {}) {
  return new BrowserSupervisor({ callbackUrl: 'http://backend.test/internal/browser/lease-1/state-urls', token: 'lease-secret', maxBytes: 1_048_576, checkpointSeconds: 60, fetch: globalThis.fetch, ...overrides });
}
function fakeContext(cookies = []) {
  return { addCookiesCalls: [], async addCookies(value) { this.addCookiesCalls.push(value); }, async cookies() { return cookies; } };
}
// Enough of a browser for start(), on a port the system picks.
function startContext() {
  return { ...fakeContext([]), on() {}, pages: () => [], async addInitScript() {} };
}
function startSupervisor(context, store, options) {
  return makeSupervisor({ healthPort: 0, connect: async () => ({ contexts: () => [context], close: async () => {} }),
    fetch: (url, init) => url.endsWith('/json/version') ? new Response('{}') : store.fetch(url, init), ...options });
}
function storedCookies(cookies) {
  return jsonResponse({ version: COOKIE_STATE_VERSION, cookies });
}
// The hub's state URLs and the object behind them. recover() ends whatever failure was given.
function cookieStore(answers = {}) {
  const store = {
    gets: 0, puts: [], requests: [],
    recover() { answers = {}; },
    async fetch(url, options = {}) {
      store.requests.push({ url, options });
      if (url.endsWith('/state-urls')) {
        return answers.urls ? answers.urls() : jsonResponse({ getUrl: 'https://store.test/get', putUrl: 'https://store.test/put' });
      }
      if (options.method === 'PUT') { store.puts.push(options.body); return new Response(null, { status: 200 }); }
      store.gets += 1;
      return answers.get ? answers.get() : storedCookies([validCookie]);
    },
  };
  return store;
}
function jsonResponse(value) {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function invokeClipboard(supervisor, url, body) {
  const request = Readable.from([Buffer.from(body)]);
  request.method = 'POST';
  request.url = url;
  const response = {
    status: 0, headers: {}, body: '',
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
    end(chunk = '') { this.body = String(chunk); },
  };
  await supervisor.handleRequest(request, response);
  return response;
}
// `events` holds what a clipboard action does to a page; the sessions that only switch focus
// emulation off are kept apart in `focus`, with the frame reads, so each can be checked on its own.
function clipboardContext(pages) {
  const events = [];
  const focus = [];
  const fakePages = pages.map(page => ({
    id: page.id,
    frames: () => page.frames.map(state => ({ evaluate: async () => { focus.push(['read', page.id]); return state; } })),
  }));
  return {
    events,
    focus,
    context: {
      pages: () => fakePages,
      async newCDPSession(page) {
        const own = [['session', page.id]];
        let emulationOnly = true;
        return {
          async send(method, params) {
            if (method === 'Emulation.setFocusEmulationEnabled') { focus.push([page.id, params.enabled]); return {}; }
            if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: `target-${page.id}` } };
            if (emulationOnly) { events.push(...own); emulationOnly = false; }
            events.push([page.id, method, params]);
            return {};
          },
          async detach() { if (!emulationOnly) events.push(['detach', page.id]); },
        };
      },
    },
  };
}

test('window.open keeps only noopener and noreferrer, so a popup opens as a tab', () => {
  const calls = [];
  const previous = globalThis.window;
  globalThis.window = { open: (...args) => { calls.push(args); return 'handle'; } };
  try {
    supervisorModule.openPopupsAsTabs();
    assert.equal(window.open('/a', 'oauth', 'popup,width=500,height=600'), 'handle');
    window.open('/b', '_blank', 'noopener, noreferrer width=10');
    window.open('/c');
    window.open('/d', 'x', null);
    assert.deepEqual(calls, [['/a', 'oauth', ''], ['/b', '_blank', 'noopener,noreferrer'], ['/c'], ['/d', 'x', null]]);
  } finally {
    globalThis.window = previous;
  }
});

test('a page in a second window is reopened as a tab of the first and its window closed', async () => {
  const events = [];
  const page = (url, windowId) => ({
    url: () => url, windowId, closed: false,
    isClosed() { return this.closed; },
    async close() { this.closed = true; events.push(['close', url]); },
    async waitForURL() {},
    async goto(target) { events.push(['goto', target]); },
  });
  const first = page('https://example.com/', 1);
  const stray = page('https://example.com/popup', 2);
  const context = {
    pages: () => [first, stray].filter(candidate => !candidate.closed),
    async newCDPSession(target) {
      return { async send() { return { windowId: target.windowId }; }, async detach() {} };
    },
    async newPage() { events.push(['newPage']); return page('about:blank', 1); },
  };
  const supervisor = makeSupervisor({ context });

  assert.equal(await supervisor.keepInFirstWindow(first), false);
  assert.equal(await supervisor.keepInFirstWindow(stray), true);
  assert.deepEqual(events, [['close', 'https://example.com/popup'], ['newPage'], ['goto', 'https://example.com/popup']]);
});

test('a dialog request for the browser that had the address before is refused, an empty one too', async () => {
  let answered = 0;
  const dialog = { page: () => ({}), type: () => 'confirm', message: () => 'Delete?', defaultValue: () => '', accept: async () => { answered++; } };
  const supervisor = makeSupervisor({ leaseId: 'lease-b' });
  supervisor.dialogs.set(dialog, 'd1');
  const send = async (body, lease) => {
    const request = Readable.from([Buffer.from(JSON.stringify(body))]);
    request.headers = lease ? { 'x-browser-lease': lease } : {};
    const response = { statusCode: 200, body: '', setHeader() {}, end(text = '') { this.body += text; } };
    await supervisor.handleDialog(request, response);
    return response;
  };
  for (const body of [{}, { id: 'd1', accept: true }]) {
    const refused = await send(body, 'lease-a');
    assert.deepEqual([refused.statusCode, refused.body, answered], [409, '', 0]);
  }
  assert.match((await send({}, 'lease-b')).body, /Delete/);
  assert.equal((await send({ id: 'd1', accept: true }, 'lease-b')).statusCode, 204);
  assert.equal(answered, 1);
});

test('dialog origin uses the initiating URL without credentials or page details', () => {
  assert.equal(supervisorModule.dialogOrigin('https://user@example.com:8443/path?q=1#part'),
    'https://example.com:8443');
  for (const url of ['about:srcdoc', 'data:text/plain,hello', 'invalid', undefined])
    assert.equal(supervisorModule.dialogOrigin(url), null);
});
