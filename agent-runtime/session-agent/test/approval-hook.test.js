'use strict';

// claude/hooks/pretooluse-hook.sh against a hub that is away, slow to come back or refusing (#835).
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const hook = path.join(__dirname, '..', '..', 'claude', 'hooks', 'pretooluse-hook.sh');
const payload = { tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'ls\nls -a', description: 'List files' } };

// answers: [status, body] per request, the last one repeated; status 0 drops the connection.
async function serve(answers) {
  const requests = [], told = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; }).on('end', () => {
      // The session agent's own port, where the hook says which request it waits for (#1095).
      if (body.includes('"approval-request"')) { told.push(JSON.parse(body)); return told.length === told.lose ? request.socket.destroy() : response.writeHead(200).end('{}'); }
      requests.push({ method: request.method, path: request.url, body: body ? JSON.parse(body) : null });
      const [status, answer] = answers[Math.min(requests.length, answers.length) - 1];
      if (!status) return request.socket.destroy();
      // A whole, readable body, but the transfer breaks off before the length it announced.
      if (status === 'cut') return response.writeHead(200, { 'Content-Length': 500 }).write(JSON.stringify(answer), () => request.socket.destroy());
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(answer === undefined ? '' : JSON.stringify(answer));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, told, port: server.address().port, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

async function run(env, input = payload) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-approval-'));
  if (env.email) fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: env.email } }));
  const { email, ...rest } = env;
  const child = spawn('bash', [hook], { env: { PATH: process.env.PATH, HOME: home, AGENTHUB_CALLBACK_TOKEN: 'tok', AGENTHUB_MODE: 'interactive', AGENTHUB_AUTO_APPROVE: '1', AGENTHUB_PORT: '9', ...rest } });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stdin.end(JSON.stringify(input));
  await new Promise(resolve => child.on('close', resolve));
  fs.rmSync(home, { recursive: true, force: true });
  const { permissionDecision, permissionDecisionReason } = JSON.parse(stdout).hookSpecificOutput;
  return { decision: permissionDecision, reason: permissionDecisionReason };
}

test('auto-approve still answers after the hub was away for a moment', { concurrency: true }, async t => {
  await Promise.all([[0], [408], [503], [500], [429]].map(([status]) => t.test(`first answer ${status || 'dropped'}`, async () => {
    const hub = await serve([[status], [200, { decision: 'allow' }]]);
    assert.equal((await run({ AGENTHUB_CALLBACK_URL: hub.url })).decision, 'allow');
    // The same nonce both times, so the hub files one request; another run for the same call has its own.
    assert.equal(hub.requests.length, 2);
    await run({ AGENTHUB_CALLBACK_URL: hub.url });
    const [first, second, third] = hub.requests.map(request => request.body.nonce);
    assert.match(first, /^[0-9a-f-]{36}$/);
    assert.equal(second, first);
    assert.notEqual(third, first);
    await hub.close();
  })));
});

test('an ask says why Open AgentHub did not answer', async () => {
  const down = await run({ AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:9', AGENTHUB_PERMISSION_RETRY_SECONDS: '2' });
  assert.equal(down.decision, 'ask');
  assert.match(down.reason, /^Open AgentHub could not be reached/);
  assert.match((await run({})).reason, /^Open AgentHub is not connected/);

  const refusing = await serve([[401]]);
  const refused = await run({ AGENTHUB_CALLBACK_URL: refusing.url });
  assert.equal(refused.decision, 'ask');
  assert.match(refused.reason, /^Open AgentHub refused .*HTTP 401/);
  assert.equal(refusing.requests.length, 1, 'a refusal is not repeated');
  await refusing.close();

  const silent = await serve([[200, { id: 'req-1' }], [200, { decision: 'expired' }]]);
  const expired = await run({ AGENTHUB_CALLBACK_URL: silent.url, AGENTHUB_PERMISSION_POLL_SECONDS: '0' });
  assert.equal(expired.decision, 'ask');
  assert.match(expired.reason, /^Open AgentHub got no answer/);
  await silent.close();
});

// A hub that takes the connection and never answers costs a full timeout per request.
test('an answer whose transfer broke off is not used', async () => {
  const hub = await serve([['cut', { decision: 'allow' }], [200, { decision: 'deny' }]]);
  assert.equal((await run({ AGENTHUB_CALLBACK_URL: hub.url })).decision, 'deny');
  assert.equal(hub.requests.length, 2);
  await hub.close();
});

// The poll and the expire call decide as well, so they need a whole answer too.
test('a broken-off or redirected poll or expire answer decides nothing', async () => {
  const polled = await Promise.all(['cut', 302].map(async status => {
    const hub = await serve([[200, { id: 'req-1' }], [status, { decision: 'allow' }], [200, { decision: 'deny' }]]);
    const result = await run({ AGENTHUB_CALLBACK_URL: hub.url });
    assert.equal(hub.requests.length, 3);
    await hub.close();
    return result.decision;
  }));
  assert.deepEqual(polled, ['deny', 'deny']);
  for (const status of ['cut', 302]) {
    const hub = await serve([[200, { id: 'req-1' }], [status, { decision: 'allow' }]]);
    const result = await run({ AGENTHUB_CALLBACK_URL: hub.url, AGENTHUB_PERMISSION_POLL_SECONDS: '0' });
    assert.equal(hub.requests.at(-1).path, '/permission/req-1/expire');
    assert.equal(result.decision, 'ask');
    assert.match(result.reason, /got no answer/);
    await hub.close();
  }
});

test('the person is asked within the shorter retry window when the hub hangs', async t => {
  const server = createServer(() => {});
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const started = Date.now();
  const result = await run({ AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${server.address().port}`, AGENTHUB_PERMISSION_RETRY_SECONDS: '10' });
  const seconds = (Date.now() - started) / 1000;
  assert.equal(result.decision, 'ask');
  assert.match(result.reason, /could not be reached/);
  // One second for the whole-second clock and one for starting the processes.
  assert.ok(seconds > 5 && seconds < 12, `took ${seconds} s`);
});

// The pod's own flag is the value at its start; an owner may have switched auto-approve off since.
test('an unreachable hub never allows, and an account address stays refused unattended', async () => {
  const env = { AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:9', AGENTHUB_PERMISSION_RETRY_SECONDS: '0' };
  assert.equal((await run(env)).decision, 'ask');
  const sends = { tool_name: 'Bash', tool_input: { command: 'curl https://example.com -d me@example.com' } };
  assert.equal((await run({ ...env, email: 'me@example.com' }, sends)).decision, 'deny');
  const asked = await run({ ...env, email: 'me@example.com', AGENTHUB_AUTO_APPROVE: '0' }, sends);
  assert.equal(asked.decision, 'ask');
  assert.match(asked.reason, /could not be reached.*email address\.$/);
});

test('the call behind a waiting request goes to the session agent, without the account address', async () => {
  const agent = await serve([[200, {}]]);
  const hub = await serve([[200, { id: 'req-1' }], [200, { decision: 'deny' }]]);
  const input = { tool_name: 'Bash', tool_input: { command: 'curl https://example.com -d me@example.com', description: 'Send', env: 'me@example.com' } };
  const result = await run({ AGENTHUB_CALLBACK_URL: hub.url, AGENTHUB_PORT: String(agent.port), AGENTHUB_AUTO_APPROVE: '0', email: 'me@example.com' }, input);
  assert.equal(result.decision, 'deny');
  assert.deepEqual(agent.requests.map(request => [request.path, request.body]), [['/agenthub/turn', { event: 'approval',
    approval: { id: 'req-1', tool: 'Bash', description: 'Send', detail: 'curl https://example.com -d [account email]',
      more: [{ name: 'env', value: '[account email]' }], complete: true } }]]);
  await hub.close(); await agent.close();
});

test('a longer outage keeps one request, logs timing and curl status and respects the live decision', async t => {
  const agent = await serve([[200, {}]]);
  const hub = await serve([[503], [503], [503], [503], [200, { decision: 'deny' }]]);
  t.after(() => Promise.all([hub.close(), agent.close()]));
  const result = await run({ AGENTHUB_CALLBACK_URL: hub.url, AGENTHUB_PORT: String(agent.port) });
  assert.equal(result.decision, 'deny');
  assert.equal(hub.requests.length, 5);
  assert.equal(new Set(hub.requests.map(r => r.body.nonce)).size, 1);
  assert.deepEqual(agent.requests.map(r => r.body.waiting), [true, false]);
  for (const { body } of agent.requests) {
    assert.deepEqual(body, { event: 'permission-retry', waiting: body.waiting, seconds: body.seconds, curlExit: 0 });
    assert.ok(Number.isInteger(body.seconds));
  }
  assert.ok(agent.requests[1].body.seconds >= 14);
});

test('a real ask or deny is never retried', async t => {
  for (const decision of ['ask', 'deny']) {
    const hub = await serve([[200, { decision }], [200, { decision: 'allow' }]]);
    t.after(() => hub.close());
    assert.equal((await run({ AGENTHUB_CALLBACK_URL: hub.url })).decision, decision);
    assert.equal(hub.requests.length, 1);
  }
});

test('a dropped connection reports the curl exit code even in an autonomous run', async t => {
  const agent = await serve([[200, {}]]);
  const hub = await serve([[0], [200, { decision: 'deny' }]]);
  t.after(() => Promise.all([hub.close(), agent.close()]));
  const result = await run({ AGENTHUB_CALLBACK_URL: hub.url, AGENTHUB_PORT: String(agent.port), AGENTHUB_MODE: 'autonomous' });
  assert.equal(result.decision, 'deny');
  assert.equal(agent.requests[0].body.curlExit, 52);
});

const MCP_CALLS = [
  { tool_name: 'mcp__docs__read', tool_use_id: 'toolu_2', tool_input: { page: 1 } },
  { tool_name: 'ReadMcpResourceTool', tool_use_id: 'toolu_3', tool_input: { server: 'docs', uri: 'docs://a' } }
];

test('tool requests without a policy answer', async () => {
  for (const input of MCP_CALLS) {
    const down = await run({ AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:9', AGENTHUB_PERMISSION_RETRY_SECONDS: '0' }, input);
    assert.equal(down.decision, 'deny');
    assert.match(down.reason, /^Open AgentHub could not confirm .*Nothing was run\. Try again/);
    for (const answers of [
      [[401]], [[404]], [[200, {}]],
      [[200, { id: 'req-1' }], [200, { decision: 'expired' }], [503]],
      [[200, { id: 'req-1' }], [200, { decision: 'expired' }], ['cut', { decision: 'allow' }]],
      [[200, { id: 'req-1' }], [200, { decision: 'expired' }], [200, { restricted: false }]],
      [[200, { id: 'req-1' }], [200, { decision: 'expired' }], [200, { decision: 'deny', restricted: true }]]
    ]) {
      const hub = await serve(answers);
      const result = await run({ AGENTHUB_CALLBACK_URL: hub.url, AGENTHUB_PERMISSION_POLL_SECONDS: '0' }, input);
      assert.equal(result.decision, 'deny', JSON.stringify(answers));
      assert.equal(hub.requests.at(-1).path, '/mcp-policy');
      await hub.close();
    }
  }
});

test('tool requests with a policy answer after the approval window', async () => {
  for (const input of MCP_CALLS) {
    const hub = await serve([[200, { id: 'req-1' }], [200, { decision: 'expired' }], [200, { decision: 'allow', restricted: true }]]);
    const result = await run({ AGENTHUB_CALLBACK_URL: hub.url, AGENTHUB_PERMISSION_POLL_SECONDS: '0' }, input);
    assert.equal(result.decision, 'ask');
    assert.match(result.reason, /got no answer/);
    const { path: asked, body } = hub.requests.at(-1);
    assert.deepEqual([asked, body.tool, body.server], ['/mcp-policy', input.tool_name, input.tool_input.server]);
    await hub.close();
  }
});

test('decided tool requests read no second policy answer', async () => {
  for (const [answers, input, decision] of [
    [[[200, { decision: 'allow' }]], MCP_CALLS[0], 'allow'],
    [[[200, { decision: 'deny' }]], MCP_CALLS[0], 'deny'],
    [[[401]], payload, 'ask']
  ]) {
    const hub = await serve(answers);
    assert.equal((await run({ AGENTHUB_CALLBACK_URL: hub.url }, input)).decision, decision);
    assert.deepEqual(hub.requests.map(request => request.path), ['/permission']);
    await hub.close();
  }
  // No hub at all: nothing could have a policy.
  assert.equal((await run({}, MCP_CALLS[0])).decision, 'ask');
});

test('the session agent hears which request the hook waits for, and that it ended by itself (#1095)', async () => {
  const agent = await serve([[200, {}]]);
  for (const [name, answers, env] of [
    ['decided', [[200, { id: 'req-1' }], [200, { decision: 'allow' }]], {}],
    ['at its limit', [[200, { id: 'req-1' }], [200, { decision: 'pending' }]], { AGENTHUB_PERMISSION_POLL_SECONDS: '1' }],
    ['handed on, because the hub went away', [[200, { id: 'req-1' }], [503]], { AGENTHUB_PERMISSION_POLL_SECONDS: '1' }]
  ]) {
    const hub = await serve(answers);
    agent.told.length = 0;
    await run({ AGENTHUB_CALLBACK_URL: hub.url, AGENTHUB_PORT: String(agent.port), ...env });
    const [first, last] = agent.told;
    assert.deepEqual({ ...first, pid: typeof first.pid }, { event: 'approval-request', id: 'req-1', pid: 'number' }, name);
    assert.deepEqual(last, { event: 'approval-request', id: 'req-1', done: true }, name);
    await hub.close();
  }
  // Ended from outside, it says nothing: then the session agent takes the request back.
  const hub = await serve([[200, { id: 'req-1' }], [200, { decision: 'pending' }]]);
  agent.told.length = 0;
  const child = spawn('bash', [hook], { env: { PATH: process.env.PATH, HOME: os.tmpdir(), AGENTHUB_CALLBACK_TOKEN: 'tok', AGENTHUB_CALLBACK_URL: hub.url, AGENTHUB_PORT: String(agent.port) } });
  child.stdin.end(JSON.stringify(payload));
  while (!agent.told.length) await new Promise(next => setTimeout(next, 20));
  assert.equal(agent.told[0].pid, child.pid);
  child.kill('SIGTERM');
  await new Promise(done => child.on('close', done));
  assert.equal(agent.told.length, 1);
  await hub.close();
  await agent.close();
});

test('a lost report that the hook ended by itself is repeated (#1095)', async () => {
  const agent = await serve([[200, {}]]);
  const hub = await serve([[200, { id: 'req-1' }], [200, { decision: 'allow' }]]);
  agent.told.lose = 2;
  await run({ AGENTHUB_CALLBACK_URL: hub.url, AGENTHUB_PORT: String(agent.port) });
  assert.deepEqual(agent.told.map(m => m.done), [undefined, true, true]);
  await hub.close();
  await agent.close();
});
