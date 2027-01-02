import { viewerToken } from '../supervisor.mjs';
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


const unfocused = { focused: false, text: '' };
const inUse = { focused: true, text: '' };
// The active element of these is frame 1.
const pointing = { ...inUse, into: 1 };
const pointingUnfocused = { ...unfocused, into: 1 };

test('clipboard paste inserts text into the focused page, not a background tab', async () => {
  const { context, browser, events } = clipboardContext([
    { id: 'background', frames: [unfocused] },
    { id: 'viewed', frames: [inUse, unfocused] },
  ]);
  await makeSupervisor({ context, browser, fetch: targetList('viewed', 'background') }).paste('hello\nworld');
  assert.deepEqual(events, [['viewed', 'Input.insertText', { text: 'hello\nworld' }]]);
});

test('clipboard targeting switches emulated focus off before it reads a page (#740)', async () => {
  const { context, browser, reads } = clipboardContext([{ id: 'background', frames: [unfocused] }, { id: 'viewed', frames: [inUse] }]);
  await makeSupervisor({ context, browser, fetch: targetList('viewed', 'background') }).paste('x');
  // Read again right before the text goes in. A tab behind the front one is not asked at all.
  assert.deepEqual(reads, [['viewed', false], ['read', 'viewed'], ['viewed', false], ['read', 'viewed']]);
});

test('clipboard targeting takes the window with the focus, and of each window only the front tab', async () => {
  const { context, browser, events } = clipboardContext([
    { id: 'first', window: 1, frames: [unfocused] }, { id: 'second', window: 2, frames: [inUse] },
    // Input over CDP can leave a tab behind with focus of its own.
    { id: 'behind', window: 1, frames: [inUse] },
  ]);
  await makeSupervisor({ context, browser, fetch: targetList('first', 'second', 'behind') }).paste('x');
  assert.deepEqual(events, [['second', 'Input.insertText', { text: 'x' }]]);
});

test('with no page focused, clipboard targeting takes the tab Chromium lists as most recently active (#740)', async () => {
  const { context, browser, events } = clipboardContext([{ id: 'blank', frames: [unfocused] }, { id: 'viewed', frames: [unfocused] }]);
  const list = targetList('viewed', 'blank');
  const requested = [];
  await makeSupervisor({ context, browser, cdpUrl: 'http://127.0.0.1:9223', fetch: url => { requested.push(url); return list(); } }).paste('x');
  assert.deepEqual([...new Set(requested)], ['http://127.0.0.1:9223/json/list']);
  assert.deepEqual(events, [['viewed', 'Input.insertText', { text: 'x' }]]);
});

test('clipboard targeting refuses when it is not clear which page is in use', async () => {
  const noList = async () => new Response('', { status: 500 });
  const cases = {
    'no target list': [[{ frames: [inUse] }, { frames: [unfocused] }], noList],
    'the front tab is none of these pages': [[{ frames: [unfocused] }, { frames: [inUse] }], targetList('elsewhere', 'page-0', 'page-1')],
    'two windows focused': [[{ frames: [inUse] }, { frames: [inUse], window: 2 }], targetList('page-0', 'page-1')],
    'two windows, none focused': [[{ frames: [unfocused] }, { frames: [unfocused], window: 2 }], targetList('page-0', 'page-1')],
    'two frames focused side by side': [[{ frames: [pointing, inUse, inUse] }], targetList('page-0')],
    'a focused frame that is not the active element': [[{ frames: [inUse, inUse] }], targetList('page-0')],
    'the active frame without the focus of the page': [[{ frames: [pointing, unfocused] }], targetList('page-0')],
    'no page': [[], targetList()],
  };
  for (const [name, [pages, fetch]] of Object.entries(cases)) {
    const { context, browser, events } = clipboardContext(pages.map((page, index) => ({ id: `page-${index}`, ...page })));
    const supervisor = makeSupervisor({ context, browser, fetch });
    await assert.rejects(supervisor.paste('x'), { status: 409 }, name);
    await assert.rejects(supervisor.copy(true), { status: 409 }, name);
    assert.deepEqual(events, [], name);
  }
});

test('clipboard targeting refuses when the focus moves before the text goes in', async () => {
  const moved = [
    // Out of the page, to another frame of it, from the address bar into it, and to another window.
    [{ frames: [inUse], then: [unfocused] }],
    [{ frames: [inUse, unfocused], then: [pointing, inUse] }],
    [{ frames: [unfocused, unfocused], then: [pointingUnfocused, unfocused] }],
    [{ frames: [unfocused], then: [inUse] }],
    [{ frames: [inUse], then: [unfocused] }, { frames: [unfocused], then: [inUse], window: 2 }],
  ];
  for (const pages of moved) {
    const { context, browser, events } = clipboardContext(pages.map((page, index) => ({ id: `page-${index}`, ...page })));
    await assert.rejects(makeSupervisor({ context, browser, fetch: targetList('page-0', 'page-1') }).paste('x'), { status: 409 });
    assert.deepEqual(events, []);
  }
});

test('clipboard targeting refuses when another tab comes to the front before the text goes in', async () => {
  const { context, browser, events } = clipboardContext([{ id: 'a', frames: [inUse] }, { id: 'b', frames: [inUse] }]);
  const lists = [targetList('a', 'b'), targetList('b', 'a')];
  await assert.rejects(makeSupervisor({ context, browser, fetch: () => lists.shift()() }).paste('x'), { status: 409 });
  assert.deepEqual(events, []);
});

test('clipboard targeting refuses while the tab in front does not answer', async () => {
  const { context, browser, events } = clipboardContext([{ id: 'viewed', frames: [inUse], stuck: true }, { id: 'other', frames: [unfocused] }]);
  await assert.rejects(makeSupervisor({ context, browser, fetch: targetList('viewed', 'other') }).paste('x'), { status: 409 });
  assert.deepEqual(events, []);
});

const isTop = params => params.executionContextId === 0 || params.frameId === 'page/0';

for (const [name, method, answer] of [
  ['its context is refused', 'Page.createIsolatedWorld', () => { throw new Error('No frame for given id found'); }],
  ['the call fails', 'Runtime.callFunctionOn', () => { throw new Error('Cannot find context with specified id'); }],
  ['the call has no result', 'Runtime.callFunctionOn', () => ({})],
  ['the script throws', 'Runtime.callFunctionOn', () => ({ result: { value: { focused: true, text: '' } }, exceptionDetails: {} })],
]) {
  const pasteWith = async (frames, broken) => {
    const { context, browser, events } = clipboardContext([{ id: 'page', frames,
      replace: (sent, params) => sent === method && broken(params) ? answer : undefined }]);
    const refused = await makeSupervisor({ context, browser, fetch: targetList('page') }).paste('x').then(() => false, error => error.status === 409);
    return { refused, inserted: events.length === 1 };
  };
  const refused = { refused: true, inserted: false }, pasted = { refused: false, inserted: true };
  test(`clipboard targeting and a frame that cannot be read, because ${name}`, async () => {
    // Never taken for a page without focus.
    assert.deepEqual(await pasteWith([unfocused, unfocused], isTop), refused, 'top frame');
    assert.deepEqual(await pasteWith([inUse, inUse], isTop), refused, 'top frame above a focused one');
    assert.deepEqual(await pasteWith([pointing, inUse], params => !isTop(params)), refused, 'the frame in use');
    assert.deepEqual(await pasteWith([inUse, unfocused], params => !isTop(params)), pasted, 'another frame');
    assert.deepEqual(await pasteWith([unfocused, unfocused], params => !isTop(params)), pasted, 'another frame, focus in the address bar');
    assert.deepEqual(await pasteWith([pointingUnfocused, unfocused], params => !isTop(params)), refused, 'the active frame, focus in the address bar');
    assert.deepEqual(await pasteWith([pointingUnfocused, unfocused], () => false), pasted, 'nothing broken, focus in the address bar');
  });
}

test('clipboard targeting refuses when the document in use is replaced before the text goes in', async () => {
  const loads = (frame, from) => ({ frame, from });
  for (const [frames, load, refused] of [
    // The frame tree is read twice in each of the two passes.
    [[inUse], loads(0, 2), true], [[inUse], loads(0, 3), true], [[inUse], loads(0, 4), true],
    [[unfocused], loads(0, 3), true],
    [[pointing, inUse], loads(1, 2), true], [[pointing, inUse], loads(1, 3), true], [[pointing, inUse], loads(1, 4), true],
    [[pointingUnfocused, unfocused], loads(0, 3), true], [[pointingUnfocused, unfocused], loads(1, 3), true],
    [[inUse, unfocused], loads(1, 3), false], [[unfocused, unfocused], loads(1, 3), false],
  ]) {
    const { context, browser, events } = clipboardContext([{ id: 'page', frames, load }]);
    const outcome = await makeSupervisor({ context, browser, fetch: targetList('page') }).paste('x').then(() => false, error => error.status === 409);
    assert.equal(outcome, refused, JSON.stringify([frames, load]));
    assert.equal(events.length, refused ? 0 : 1);
  }
});

test('clipboard targeting skips a tab without a window, but not one whose window cannot be read', async () => {
  for (const [message, expected] of [['Browser window not found', 'behind'], ['No target with given id', undefined]]) {
    const { context, browser, events } = clipboardContext([
      { id: 'front', frames: [inUse], windowError: message }, { id: 'behind', frames: [inUse] },
    ]);
    const paste = makeSupervisor({ context, browser, fetch: targetList('front', 'behind') }).paste('x');
    if (expected) await paste; else await assert.rejects(paste, { status: 409 });
    assert.deepEqual(events, expected ? [[expected, 'Input.insertText', { text: 'x' }]] : []);
  }
});

test('nothing is pasted once the hub has given up waiting', async () => {
  const { context, browser, events } = clipboardContext([{ id: 'page', frames: [inUse] }]);
  await assert.rejects(makeSupervisor({ context, browser, fetch: targetList('page'), clipboardBudgetMs: -1 }).paste('x'), { status: 409 });
  assert.deepEqual(events, []);
});

test('the way from the top document to the active element leads through frames that were read', () => {
  const { focusPath } = supervisorModule;
  const frame = (id, parentId, into, focused = true) => ({ id, parentId, into, focused });
  const ids = (top, ...others) => focusPath(top, [top, ...others])?.map(entry => entry.id);
  assert.deepEqual(ids(frame('top')), ['top']);
  assert.deepEqual(ids(frame('top', undefined, 'a'), frame('a', 'top', 'b'), frame('b', 'a'), frame('c', 'top', undefined, false)), ['top', 'a', 'b']);
  assert.deepEqual(ids(frame('top', undefined, 'a', false), frame('a', 'top', undefined, false)), ['top', 'a']);
  assert.equal(ids(frame('top', undefined, 'a')), undefined);
  assert.equal(ids(frame('top', undefined, 'a', false)), undefined);
  assert.equal(ids(frame('top', undefined, 'a'), frame('a', 'top', undefined, false)), undefined);
  assert.equal(ids(frame('top'), frame('a', 'top')), undefined);
  assert.equal(ids(frame('top', undefined, 'top')), undefined);
});

test('clipboard copy reads the focused frame before Chromium runs its copy or cut command', async () => {
  const { context, browser, events } = clipboardContext([
    { id: 'page', frames: [{ ...pointing, text: 'outer' }, { focused: true, text: 'inner' }] },
  ]);
  const supervisor = makeSupervisor({ context, browser, fetch: targetList('page') });

  assert.equal(await supervisor.copy(false), 'inner');
  assert.equal(await supervisor.copy(true), 'inner');

  const commands = events.filter(event => event[1] === 'Input.dispatchKeyEvent').map(event => [event[2].type, event[2].commands, event[2].key, event[2].modifiers]);
  assert.deepEqual(commands, [
    ['rawKeyDown', ['copy'], 'c', 2], ['keyUp', undefined, 'c', 2],
    ['rawKeyDown', ['cut'], 'x', 2], ['keyUp', undefined, 'x', 2],
  ]);
});

test('clipboard copy with nothing selected leaves the page untouched', async () => {
  const { context, browser, events } = clipboardContext([{ id: 'page', frames: [inUse] }]);
  assert.equal(await makeSupervisor({ context, browser, fetch: targetList('page') }).copy(true), '');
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
    activeElement: active, hasFocus: () => true,
    getSelection: () => ({ toString: () => 'page text' }),
  });
  try {
    globalThis.document = doc({ tagName: 'INPUT', type: 'text', value: 'alpha beta', selectionStart: 6, selectionEnd: 10 });
    assert.deepEqual(supervisorModule.readFrameSelection(), { focused: true, text: 'beta' });
    globalThis.document = doc({ tagName: 'INPUT', type: 'password', value: 'secret', selectionStart: 0, selectionEnd: 6 });
    assert.equal(supervisorModule.readFrameSelection().text, '');
    globalThis.document = doc({ tagName: 'BODY' });
    assert.equal(supervisorModule.readFrameSelection().text, 'page text');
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
  request.headers = { 'x-browser-viewer': viewerToken('lease-secret') };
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
    fetch: (url, init) => url.endsWith('/json/version') ? new Response('{}') : url.endsWith('/values') ? jsonResponse({ restricted: false, entries: [] }) : store.fetch(url, init), ...options });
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
  request.headers = { 'x-browser-viewer': viewerToken('lease-secret') };
  await supervisor.handleRequest(request, response);
  return response;
}
// Chromium's list of targets, most recently active first.
function targetList(...ids) {
  return async () => jsonResponse([{ type: 'service_worker', id: 'target-sw' }, ...ids.map(id => ({ type: 'page', id: `target-${id}` }))]);
}
// `events` holds what a clipboard action does to a page, `reads` how its focus was read. The first
// frame of a page contains the others. With `then`, the frames answer that from the second read on.
function clipboardContext(pages) {
  const events = [];
  const reads = [];
  const fakePages = pages.map(page => {
    const main = {};
    return { id: page.id, window: page.window ?? 1, states: page.frames, later: page.then, stuck: page.stuck, replace: page.replace, load: page.load, windowError: page.windowError, mainFrame: () => main, frames: () => [main, ...page.frames.slice(1).map(() => ({}))] };
  });
  return {
    events,
    reads,
    browser: { newBrowserCDPSession: async () => ({
      async send(method, { targetId }) {
        const page = fakePages.find(entry => `target-${entry.id}` === targetId);
        if (page?.windowError) throw new Error(page.windowError);
        return { windowId: page?.window ?? 1 };
      },
      detach: async () => {},
    }) },
    context: {
      pages: () => fakePages,
      async newCDPSession(page) {
        if (!page.id) throw new Error('This frame does not have a separate CDP session');
        return {
          async send(method, params) {
            if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: `target-${page.id}` } };
            if (page.stuck) return new Promise(() => {});
            if (method === 'Emulation.setFocusEmulationEnabled') { reads.push([page.id, params.enabled]); return {}; }
            if (method === 'Page.getFrameTree') {
              page.trees = (page.trees ?? 0) + 1;
              const [top, ...childFrames] = page.states.map((_, index) => ({ frame: {
                id: `${page.id}/${index}`, ...(index && { parentId: `${page.id}/0` }),
                loaderId: page.load?.frame === index && page.trees >= page.load.from ? 'next' : 'first',
              } }));
              return { frameTree: { ...top, childFrames } };
            }
            const replaced = page.replace?.(method, params);
            if (replaced) return replaced();
            if (method === 'Page.createIsolatedWorld') return { executionContextId: Number(params.frameId.split('/')[1]) };
            if (method === 'Runtime.callFunctionOn') {
              const frame = params.executionContextId;
              if (frame === 0 && params.returnByValue) { page.round = (page.round ?? 0) + 1; reads.push(['read', page.id]); }
              const { into, focused, text } = (page.round > 1 && page.later ? page.later : page.states)[frame];
              return { result: params.returnByValue ? { value: { focused, text } } : { objectId: String(into ?? '') } };
            }
            if (method === 'DOM.describeNode') return { node: { nodeName: 'IFRAME', frameId: `${page.id}/${params.objectId}` } };
            events.push([page.id, method, params]);
            return {};
          },
          async detach() {},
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

test('viewer header is required except for health checks and Origin is refused', async () => {
  const supervisor = makeSupervisor();
  const valid = { 'x-browser-viewer': viewerToken('lease-secret') };
  for (const [url, headers, expected] of [
    ['/healthz', {}, 200], ['/healthz', { origin: '' }, 403], ['/viewport', {}, 403],
    ['/viewport', { 'x-browser-viewer': '0'.repeat(64) }, 403],
    ['/viewport', { ...valid, origin: 'https://example.com' }, 403], ['/viewport', valid, 404],
  ]) {
    let status;
    await supervisor.handleRequest({ method: 'GET', url, headers }, {
      writeHead(code) { status = code; }, end() {},
    });
    assert.equal(status, expected);
  }
});
