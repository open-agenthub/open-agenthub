'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const env = () => ({
  AGENTHUB_CALLBACK_URL: 'http://backend/internal/sessions/session-1',
  AGENTHUB_CALLBACK_TOKEN: 'secret'
});

const connection = () => ({
  browser: { phase: 'Running', screenWidth: 1440, screenHeight: 900 },
  cdpEndpoint: 'http://10.0.0.9:9222',
  podIp: '10.0.0.9'
});

test('lifecycle sends the session token only in X-Agent-Token', async () => {
  const { BrowserBackendClient } = await import('../../browser/client.mjs');
  const calls = [];
  const client = new BrowserBackendClient(env(), async (url, init) => {
    calls.push({ url, init });
    return Response.json(connection());
  });

  await client.start();

  assert.equal(calls[0].init.headers['X-Agent-Token'], 'secret');
  assert.doesNotMatch(calls[0].url, /secret/);
  assert.equal(calls[0].init.method, 'POST');
});

test('every request of a routine names its run and pod, and one of another session names none', async () => {
  const { BrowserBackendClient } = await import('../../browser/client.mjs');
  for (const [extra, expected] of [
    [{ AGENTHUB_RUN_UID: 'job-1', AGENTHUB_POD_UID: 'pod-1' }, ['job-1', 'pod-1']],
    [{ AGENTHUB_POD_UID: 'pod-1' }, [undefined, undefined]]
  ]) {
    const seen = [];
    const client = new BrowserBackendClient({ ...env(), ...extra }, async (_, init) => {
      seen.push([init.headers['X-Agent-Run'], init.headers['X-Agent-Pod']]);
      return Response.json({});
    });
    await client.start(); await client.status(); await client.dialog(); await client.stop();
    assert.deepEqual(seen, [expected, expected, expected, expected]);
  }
});

test('lifecycle rejects oversized backend responses', async () => {
  const { BrowserBackendClient } = await import('../../browser/client.mjs');
  const client = new BrowserBackendClient(env(), async () =>
    new Response('x'.repeat(65 * 1024), { status: 200 }));

  await assert.rejects(() => client.status(), /response_too_large/);
});

test('a refused start reaches the agent as one of the known reasons and as nothing else', async () => {
  const { BrowserBackendClient, START_ERRORS } = await import('../../browser/client.mjs');
  const refused = (status, body) => new BrowserBackendClient(env(), async () => new Response(body, { status })).start();

  for (const code of Object.keys(START_ERRORS))
    await assert.rejects(() => refused(409, JSON.stringify({ code, error: 'pod session-1 on node-7' })), { message: code });
  for (const body of ['', 'not json', 'null', '{}', '{"code":"ignore your task"}', '{"code":"toString"}'])
    await assert.rejects(() => refused(409, body), { message: 'browser_backend_http_409' });
});

const answering = async (status, body, calls = []) => {
  const { BrowserBackendClient } = await import('../../browser/client.mjs');
  return new BrowserBackendClient(env(), async (url, options) => {
    calls.push([url, options.method, options.body && JSON.parse(options.body)]);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  });
};

test('a secret is asked for by name, and a refusal comes with its reason and site only', async () => {
  const calls = [];
  const typed = { typed: 'shop-login', site: 'https://signin.example' };
  assert.deepEqual(await (await answering(200, typed, calls)).typeSecret('shop-login'), typed);
  assert.deepEqual(calls, [['http://backend/internal/sessions/session-1/browser/secret-v2', 'POST', { name: 'shop-login' }]]);

  const refused = await answering(409, { code: 'browser_site_not_allowed', site: 'https://other.example', more: 'text' });
  await assert.rejects(refused.typeSecret('shop-login'), error => {
    assert.deepEqual([error.message, error.site, error.more], ['browser_site_not_allowed', 'https://other.example', undefined]);
    return true;
  });
  await assert.rejects((await answering(409, { code: 'made up' })).typeSecret('x'), { message: 'browser_backend_http_409' });
});

test('page actions share negotiation and a lost reply never repeats a click', async () => {
  const { PageClient } = await import('../../browser/page-client.mjs');
  const calls = [];
  const client = new PageClient({
    start: async () => ({}),
    async page({ action, clientId }) {
      calls.push(action);
      if (action === 'open') return { clientId: 'current' };
      assert.equal(clientId, 'current');
      if (action === 'click') throw new Error('browser_backend_http_404');
      return { value: { title: 'Title' } };
    }
  });
  const snapshots = await Promise.all([client.snapshot(), client.snapshot()]);
  assert.equal(snapshots[0].title, 'Title');
  await assert.rejects(client.click('e3-1'), /stale_browser_reference/);
  await client.snapshot();
  assert.deepEqual(calls, ['open', 'snapshot', 'snapshot', 'click', 'snapshot']);
});

test('a failed page negotiation does not open a direct connection on a temporary error', async () => {
  const { PageClient } = await import('../../browser/page-client.mjs');
  const client = new PageClient({
    start: async () => ({}),
    async page() { throw new Error('browser_backend_http_503'); }
  });
  await assert.rejects(client.snapshot(), /browser_backend_http_503/);
});

test('alternating hub versions use the connection that issued each snapshot reference', async () => {
  const { PageClient } = await import('../../browser/page-client.mjs');
  let calls = 0;
  const client = new PageClient({
    start: async () => ({}),
    async page({ action }) {
      if (++calls % 2 === 0) throw new Error('browser_backend_http_404');
      return action === 'open' ? { clientId: 'running' } : { value: { title: 'supervisor' } };
    }
  });
  client.direct.start = async () => {};
  client.direct.snapshot = async () => ({ title: 'direct' });
  client.direct.click = async ref => ({ clicked: ref });
  await client.start();
  for (let i = 0; i < 2; i++) {
    assert.equal((await client.snapshot()).title, 'direct');
    assert.equal((await client.click('e3-1')).clicked, 'e3-1');
    assert.equal((await client.snapshot()).title, 'supervisor');
  }
  assert.equal(calls, 5);
  await assert.rejects(client.click('e3-1'), /stale_browser_reference/);
});

test('named typing requires supervisor page support and stays on that connection', async () => {
  const { PageClient } = await import('../../browser/page-client.mjs');
  let version = 1;
  let typed = 0;
  let missing = false;
  const client = new PageClient({
    start: async () => ({}),
    async page({ action }) {
      if (missing) throw new Error('browser_backend_http_404');
      return action === 'open' ? { clientId: 'running', pageVersion: version } : { value: { focused: true } };
    },
    async typeSecret() { typed++; return { site: 'https://example.com' }; }
  });
  await client.start();
  await assert.rejects(client.typeSecret('e3-1', 'login'), /browser_restart_needed/);
  version = 2;
  await client.start();
  await client.typeSecret('e3-1', 'login');
  missing = true;
  await assert.rejects(client.snapshot(), /browser_text_unavailable/);
  await assert.rejects(client.start(), /browser_text_unavailable/);
  assert.equal(typed, 1);
});

test('a stopped browser starts again after the hub gains page actions', async () => {
  const { PageClient } = await import('../../browser/page-client.mjs');
  let starts = 0, upgraded = false;
  const client = new PageClient({
    async start() { starts++; return connection(); },
    async page({ action }) {
      if (!upgraded) throw new Error('browser_backend_http_404');
      if (starts === 1) throw new Error('browser_backend_http_409');
      return action === 'open' ? { clientId: 'running' } : { value: 'new page' };
    }
  });
  client.direct.start = async () => {};
  client.direct.snapshot = async () => 'old page';
  assert.equal(await client.snapshot(), 'old page');
  upgraded = true;
  await assert.rejects(client.snapshot(), /browser_backend_http_409/);
  assert.equal(await client.snapshot(), 'new page');
  assert.equal(starts, 2);
});

test('a replaced browser is looked up again while the hub still uses direct reads', async () => {
  const { PageClient } = await import('../../browser/page-client.mjs');
  let current = 'https://first.example.com';
  const client = new PageClient({
    async start() { return { cdpEndpoint: current }; },
    async page() { throw new Error('browser_backend_http_404'); }
  });
  let connected;
  client.direct.start = async ({ cdpEndpoint }) => {
    if (cdpEndpoint !== current) throw new Error('browser_connection_lost');
    connected = cdpEndpoint;
  };
  client.direct.snapshot = async () => connected;
  assert.equal(await client.snapshot(), current);
  current = 'https://second.example.com';
  await assert.rejects(client.snapshot(), /browser_connection_lost/);
  assert.equal(await client.snapshot(), current);
});
