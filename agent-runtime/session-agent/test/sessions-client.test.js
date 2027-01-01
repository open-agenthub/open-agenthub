'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const env = () => ({
  AGENTHUB_CALLBACK_URL: 'http://backend/internal/sessions/session-1',
  AGENTHUB_CALLBACK_TOKEN: 'secret-token-never-leak',
  AGENTHUB_SESSION_ID: 'session-1'
});

const sessionInfo = (overrides = {}) => ({
  id: 'child-1',
  title: 'Worker',
  owner: 'user-1',
  parentSessionId: 'session-1',
  mode: 'Autonomous',
  phase: 'Running',
  agent: 'Claude',
  authMode: 'Subscription',
  ...overrides
});

test('create posts spawn with X-Agent-Token and defaults mode Interactive', async () => {
  const { SessionsBackendClient } = await import('../../sessions/client.mjs');
  const calls = [];
  const client = new SessionsBackendClient(env(), async (url, init) => {
    calls.push({ url, init });
    return Response.json(sessionInfo());
  });

  const result = await client.create({ title: 'Worker', prompt: 'do work' });

  assert.equal(calls[0].url, 'http://backend/internal/sessions/session-1/spawn');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['X-Agent-Token'], 'secret-token-never-leak');
  assert.doesNotMatch(calls[0].url, /secret/);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.mode, 'Interactive');
  assert.equal(body.title, 'Worker');
  assert.equal(body.prompt, 'do work');
  assert.equal(body.parentSessionId, 'session-1');
  assert.equal(result.id, 'child-1');
});

test('get and delete use peer path; listChildren uses children path', async () => {
  const { SessionsBackendClient } = await import('../../sessions/client.mjs');
  const calls = [];
  const client = new SessionsBackendClient(env(), async (url, init) => {
    calls.push({ url, method: init.method });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    if (url.endsWith('/children')) return Response.json([sessionInfo()]);
    return Response.json(sessionInfo({ phase: 'Succeeded' }));
  });

  assert.equal((await client.get('child-1')).phase, 'Succeeded');
  assert.equal((await client.listChildren())[0].id, 'child-1');
  assert.deepEqual(await client.delete('child-1'), { deleted: true });

  assert.deepEqual(calls.map(c => [c.method, c.url]), [
    ['GET', 'http://backend/internal/sessions/session-1/peer/child-1'],
    ['GET', 'http://backend/internal/sessions/session-1/children'],
    ['DELETE', 'http://backend/internal/sessions/session-1/peer/child-1']
  ]);
});

test('convert posts to the peer convert route with the interactive target', async () => {
  const { SessionsBackendClient } = await import('../../sessions/client.mjs');
  const calls = [];
  const client = new SessionsBackendClient(env(), async (url, init) => {
    calls.push({ url, init });
    return Response.json(sessionInfo({ mode: 'Interactive', phase: 'Pending', convertedFrom: 'Autonomous' }));
  });

  const result = await client.convert('child-1', { uiMode: 'terminal', resume: false });

  assert.equal(result.convertedFrom, 'Autonomous');
  assert.equal(calls[0].url, 'http://backend/internal/sessions/session-1/peer/child-1/convert');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['X-Agent-Token'], 'secret-token-never-leak');
  assert.deepEqual(JSON.parse(calls[0].init.body), { mode: 'interactive', uiMode: 'terminal', resume: false });
});

test('account status and switch address this session without an id and a descendant through the peer route', async () => {
  const { SessionsBackendClient } = await import('../../sessions/client.mjs');
  const calls = [];
  const client = new SessionsBackendClient(env(), async (url, init) => {
    calls.push({ url, init });
    if (init.method === 'PATCH') return Response.json(sessionInfo({ credentialId: 'home0002' }));
    return Response.json({ sessionId: 'session-1', account: { id: 'work0001', isExhausted: true }, alternatives: [] });
  });

  assert.equal((await client.accountStatus()).account.isExhausted, true);
  assert.equal((await client.accountStatus('child 1')).sessionId, 'session-1');
  assert.equal((await client.switchAccount(undefined, 'home0002')).credentialId, 'home0002');
  await client.switchAccount('child 1', 'home0002');

  assert.deepEqual(calls.map(c => [c.init.method, c.url]), [
    ['GET', 'http://backend/internal/sessions/session-1/account-status'],
    ['GET', 'http://backend/internal/sessions/session-1/peer/child%201/account-status'],
    ['PATCH', 'http://backend/internal/sessions/session-1/credential'],
    ['PATCH', 'http://backend/internal/sessions/session-1/peer/child%201/credential']
  ]);
  assert.deepEqual(JSON.parse(calls[2].init.body), { credentialId: 'home0002' });
  assert.equal(calls[2].init.headers['X-Agent-Token'], 'secret-token-never-leak');
});

test('rejects oversized backend responses with stable code', async () => {
  const { SessionsBackendClient } = await import('../../sessions/client.mjs');
  const client = new SessionsBackendClient(env(), async () =>
    new Response('x'.repeat(65 * 1024), { status: 200 }));

  await assert.rejects(() => client.get('child-1'), /sessions_backend_response_too_large/);
});

test('maps http errors to stable codes and never includes the token', async () => {
  const { SessionsBackendClient } = await import('../../sessions/client.mjs');
  const client = new SessionsBackendClient(env(), async () =>
    new Response('nope', { status: 429 }));

  await assert.rejects(async () => {
    try {
      await client.create({ title: 'x', prompt: 'y' });
    } catch (error) {
      assert.doesNotMatch(String(error), /secret-token-never-leak/);
      throw error;
    }
  }, /sessions_backend_http_429/);
});

test('requires callback url, token, and session id', async () => {
  const { SessionsBackendClient } = await import('../../sessions/client.mjs');
  assert.throws(() => new SessionsBackendClient({}), /sessions_backend_not_configured/);
  assert.throws(
    () => new SessionsBackendClient({
      AGENTHUB_CALLBACK_URL: 'not-a-url',
      AGENTHUB_CALLBACK_TOKEN: 't',
      AGENTHUB_SESSION_ID: 's'
    }),
    /sessions_backend_invalid_url/
  );
});

test('collections accept large lists and JSON-escaped inbox batches while retaining a bound', async () => {
  const { SessionsBackendClient } = await import('../../sessions/client.mjs');
  const escapedBody = String.fromCharCode(92).concat('u4e00').repeat(4000);
  const inboxJson = '{"messages":[' + Array.from({ length: 4 }, () => '{"body":"' + escapedBody + '"}').join(',') + ']}';
  assert.ok(Buffer.byteLength(inboxJson) > 64 * 1024);
  const inboxClient = new SessionsBackendClient(env(), async () => new Response(inboxJson));
  assert.equal((await inboxClient.inbox()).messages[0].body.length, 4000);
  for (const method of ['listChildren', 'listProjectAgents', 'inbox']) {
    const records = Array.from({ length: 40 }, () => sessionInfo({ title: 'x'.repeat(2000) }));
    const client = new SessionsBackendClient(env(), async () => Response.json(records));
    assert.equal((await client[method]()).length, 40);
    const oversized = new SessionsBackendClient(env(), async () => new Response('x'.repeat(4 * 1024 * 1024 + 1)));
    await assert.rejects(() => oversized[method](), /sessions_backend_response_too_large/);
  }
});

test('pause and resume use peer routes and preserve the decision id', async () => {
  const { SessionsBackendClient } = await import('../../sessions/client.mjs');
  const calls = [];
  const client = new SessionsBackendClient(env(), async (url, init) => {
    calls.push([init.method, new URL(url).pathname, JSON.parse(init.body)]);
    return Response.json({ status: 'refused' });
  });
  for (const op of ['pause', 'resume']) {
    const request = { requestId: '00000000-0000-4000-8000-000000000002', reason: 'Maintenance',
      ...(op === 'resume' ? { decisionId: 'choice' } : {}) };
    await client.control('target', op, request);
    assert.deepEqual(calls.at(-1), ['POST', '/internal/sessions/session-1/peer/target/control/' + op, request]);
  }
});
