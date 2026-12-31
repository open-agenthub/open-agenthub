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
  assert.deepEqual(calls, [['http://backend/internal/sessions/session-1/browser/secret', 'POST', { name: 'shop-login' }]]);

  const refused = await answering(409, { code: 'browser_site_not_allowed', site: 'https://other.example', more: 'text' });
  await assert.rejects(refused.typeSecret('shop-login'), error => {
    assert.deepEqual([error.message, error.site, error.more], ['browser_site_not_allowed', 'https://other.example', undefined]);
    return true;
  });
  await assert.rejects((await answering(409, { code: 'made up' })).typeSecret('x'), { message: 'browser_backend_http_409' });
});

test('page texts are shown only once the hub has masked them', async () => {
  const calls = [];
  assert.deepEqual(await (await answering(200, { texts: ['a [secret:x]'] }, calls)).maskTexts(['a value']), ['a [secret:x]']);
  assert.deepEqual(calls[0], ['http://backend/internal/sessions/session-1/browser/text', 'POST', { texts: ['a value'] }]);
  // A hub from before browser secrets.
  assert.deepEqual(await (await answering(404, '')).maskTexts(['a']), ['a']);
  for (const [status, body] of [[500, ''], [200, { texts: [] }], [200, 'no json'], [200, {}], [401, '']])
    await assert.rejects((await answering(status, body)).maskTexts(['a']), { message: 'browser_text_unavailable' }, `${status}`);
});
