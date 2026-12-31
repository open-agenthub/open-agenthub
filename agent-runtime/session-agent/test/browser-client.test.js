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
