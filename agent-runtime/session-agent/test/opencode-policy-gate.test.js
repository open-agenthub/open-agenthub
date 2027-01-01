'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const gateModule = import('../../opencode/policy-gate.mjs');
const pluginModule = import('../../opencode/policy-plugin.mjs');

const ENV = {
  AGENTHUB_MODE: 'autonomous', AGENTHUB_CALLBACK_URL: 'http://hub.example.com/internal/sessions/s1',
  AGENTHUB_CALLBACK_TOKEN: 'tok', AGENTHUB_APPROVAL_INTERVAL_MS: '10', AGENTHUB_APPROVAL_POLLS: '3'
};

// The hub files a request once per nonce, so every request needs one of its own.
function withoutNonce({ nonce, ...body }) {
  assert.match(nonce, /^[0-9a-f-]{36}$/);
  return body;
}

function hub(routes) {
  const calls = [], told = [];
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(url).pathname.replace('/internal/sessions/s1', '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (pathname === '/agenthub/turn') { told.push(body); return { ok: true }; }
    calls.push({ method: init.method, pathname, body });
    const handler = routes[pathname];
    if (!handler) return { ok: false, text: async () => '{}' };
    const value = typeof handler === 'function' ? handler(body) : handler;
    return { ok: true, text: async () => JSON.stringify(value) };
  };
  return { calls, told, fetchImpl };
}

async function gate(routes, env = ENV, servers = []) {
  const { createGate } = await gateModule;
  const h = hub(routes);
  return { h, run: createGate({ env, fetchImpl: h.fetchImpl, sleep: async () => {}, servers }) };
}

test('the plugin module exports nothing but the plugin', async () => {
  // OpenCode calls every exported function as a plugin at startup.
  assert.deepEqual(Object.keys(await pluginModule), ['AgentHubPolicy']);
});

test('built-in tools are named as the hub policy names them', async () => {
  const { hubTool } = await gateModule;
  assert.deepEqual(hubTool('bash', { command: 'git status', description: 'x' }),
    { name: 'Bash', input: { command: 'git status' } });
  assert.deepEqual(hubTool('apply_patch', { patchText: '…' }), { name: 'Edit', input: {} });
  assert.deepEqual(hubTool('read', {}), { name: 'Read', input: {} });
});

test('MCP tools map to mcp__server__tool, longest server name first', async () => {
  const { hubTool, mcpServerNames } = await gateModule;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-gate-'));
  const config = path.join(dir, 'mcp.json');
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { 'my-srv': {}, my: {}, 'bad name': {} } }));
  const servers = mcpServerNames({ AGENTHUB_MCP_CONFIG: config });
  assert.deepEqual(servers, ['my-srv', 'my']);
  assert.equal(hubTool('my-srv_say_hi', {}, servers).name, 'mcp__my-srv__say_hi');
  assert.equal(hubTool('my_tool', {}, servers).name, 'mcp__my__tool');
  assert.equal(hubTool('unknown', {}, servers).name, 'unknown');
  assert.deepEqual(mcpServerNames({}), []);
});

test('resource policy receives the selected server instead of an empty input', async () => {
  for (const tool of ['read_mcp_resource', 'list_mcp_resources', 'list_mcp_resource_templates']) {
    const { h, run } = await gate({ '/agent-policy': { decision: 'deny' } });
    await assert.rejects(run(tool, { server: 'probe-srv', uri: 'proof://sample' }), /Blocked by the session policy/);
    assert.deepEqual(h.calls[0].body, { tool, input: { server: 'probe-srv', uri: 'proof://sample' } });
  }
});

test('an allowed call runs after a single policy check', async () => {
  const { h, run } = await gate({ '/agent-policy': { decision: 'allow' } });
  await run('bash', { command: 'git status' });
  assert.deepEqual(h.calls, [{ method: 'POST', pathname: '/agent-policy',
    body: { tool: 'Bash', input: { command: 'git status' } } }]);
});

test('a denied call throws the reason the model sees', async () => {
  const { run } = await gate({ '/agent-policy': { decision: 'deny' } });
  await assert.rejects(run('bash', { command: 'rm -rf /' }), /Blocked by the session policy/);
});

test('"ask" goes to the permission endpoint and an approval is rechecked', async () => {
  let policyCalls = 0;
  const { h, run } = await gate({
    '/agent-policy': () => ({ decision: policyCalls++ === 0 ? 'ask' : 'allow' }),
    '/permission': { decision: 'allow' }
  });
  await run('edit', { filePath: 'a' });
  assert.deepEqual(h.calls.map(call => call.pathname), ['/agent-policy', '/permission', '/agent-policy']);
  assert.deepEqual(withoutNonce(h.calls[1].body), { tool: 'Edit', input: 'File change request' });
});

test('an approval loses to a sharing policy that now denies', async () => {
  let policyCalls = 0;
  const { run } = await gate({
    '/agent-policy': () => ({ decision: policyCalls++ === 0 ? 'ask' : 'deny' }),
    '/permission': { decision: 'allow' }
  });
  await assert.rejects(run('my_tool', {}), /not approved/);
});

test('a pending request is polled until someone answers', async () => {
  let polls = 0;
  const { run } = await gate({
    '/agent-policy': { decision: 'ask' },
    '/permission': { id: 'req1' },
    '/permission/req1': () => ({ decision: ++polls < 2 ? 'pending' : 'allowAlways' })
  });
  await run('bash', { command: 'npm test' });
  assert.equal(polls, 2);
});

test('waiting for a person goes on while the hub is away, and ends at a refusal or a broken answer', async () => {
  const { createGate } = await gateModule;
  for (const [answer, polls, runs] of [[403, 1, false], [{ decision: 'maybe' }, 1, false], ['not json', 1, false], [503, 2, true]]) {
    const calls = [];
    const fetchImpl = async url => {
      const pathname = new URL(url).pathname.replace('/internal/sessions/s1', '');
      calls.push(pathname);
      if (pathname === '/agent-policy') return { ok: true, text: async () => '{"decision":"ask"}' };
      if (pathname === '/permission') return { ok: true, text: async () => '{"id":"r"}' };
      if (calls.filter(c => c === '/permission/r').length > 1) return { ok: true, text: async () => '{"decision":"allow"}' };
      if (typeof answer === 'number') return { ok: false, status: answer };
      return { ok: true, text: async () => typeof answer === 'string' ? answer : JSON.stringify(answer) };
    };
    const run = createGate({ env: ENV, fetchImpl, sleep: async () => {}, servers: [] })('bash', { command: 'ls' });
    if (runs) await run; else await assert.rejects(run, /not approved/);
    assert.equal(calls.filter(c => c.startsWith('/permission/r')).length, polls, String(answer));
  }
});

test('an unanswered request expires and the call is denied', async () => {
  const { h, run } = await gate({
    '/agent-policy': { decision: 'ask' },
    '/permission': { id: 'req1' },
    '/permission/req1': { decision: 'pending' },
    '/permission/req1/expire': { decision: 'expired' }
  });
  await assert.rejects(run('bash', { command: 'npm test' }), /not approved/);
  assert.equal(h.calls.filter(call => call.pathname === '/permission/req1').length, 3);
  assert.equal(h.calls.at(-1).pathname, '/permission/req1/expire');
});

test('an unreachable hub fails closed in every mode', async () => {
  for (const mode of ['interactive', 'autonomous']) {
    const { run } = await gate({}, { ...ENV, AGENTHUB_MODE: mode });
    await assert.rejects(run('bash', { command: 'ls' }), /could not be reached/);
  }
  const { run } = await gate({ '/agent-policy': { decision: 'allow' } },
    { ...ENV, AGENTHUB_CALLBACK_URL: '' });
  await assert.rejects(run('read', {}), /could not be reached/);
});

test('a hub that is away is asked again, and a lost request stays one request', async () => {
  const { createGate } = await gateModule;
  const answers = { '/agent-policy': [503, null, { decision: 'ask' }, { decision: 'ask' }], '/permission': [504, { decision: 'allow' }] };
  const bodies = [], waits = [], slept = [];
  const fetchImpl = async (url, init) => {
    const { pathname, port } = new URL(url), body = init.body && JSON.parse(init.body);
    if (port) { waits.push([pathname, body]); return { ok: true }; }
    const answer = answers[pathname.replace('/internal/sessions/s1', '')].shift();
    if (pathname.endsWith('/permission')) bodies.push(body);
    if (answer === null) throw new TypeError('fetch failed');
    return typeof answer === 'number' ? { ok: false, status: answer } : { ok: true, text: async () => JSON.stringify(answer) };
  };
  await createGate({ env: { ...ENV, AGENTHUB_PORT: '7000' }, fetchImpl, sleep: async ms => { slept.push(ms); }, servers: [] })('bash', { command: 'ls' });
  assert.deepEqual(slept, [1000, 2000, 1000]);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1], bodies[0]);
  // One start and one end for each wait, for the pod log.
  assert.deepEqual(waits.map(([pathname, body]) => [pathname, body.event, body.waiting]), [
    ['/agenthub/turn', 'permission-retry', true], ['/agenthub/turn', 'permission-retry', false],
    ['/agenthub/turn', 'permission-retry', true], ['/agenthub/turn', 'permission-retry', false]]);
});

test('bookkeeping tools are not put in front of an approver', async () => {
  const { h, run } = await gate({});
  await run('todowrite', { todos: [] });
  await run('question', {});
  assert.equal(h.calls.length, 0);
});

test('an approval request names the server of a resource tool, and of no other tool', async () => {
  const { h, run } = await gate({ '/agent-policy': { decision: 'ask' }, '/permission': { decision: 'allow' } },
    { ...ENV, AGENTHUB_MODE: 'interactive' }, ['docs']);
  await run('read_mcp_resource', { server: 'docs', uri: 'docs://1' });
  await run('list_mcp_resources', {});
  await run('docs_search', { server: 'other' });
  assert.deepEqual(h.calls.filter(c => c.pathname === '/permission').map(c => withoutNonce(c.body)), [
    { tool: 'read_mcp_resource', input: 'Tool request', server: 'docs' },
    { tool: 'list_mcp_resources', input: 'Tool request' },
    { tool: 'mcp__docs__search', input: 'MCP tool request' }
  ]);
});

test('an interrupted turn takes back its own requests at once, and no others (#1095)', async () => {
  let number = 0, answer = { decision: 'pending' };
  const h = hub(new Proxy({}, { get: (_, pathname) => pathname === '/agent-policy' ? { decision: 'ask' }
    : pathname === '/permission' ? () => ({ id: 'r' + ++number }) : () => answer }));
  const { createGate } = await gateModule;
  const run = createGate({ env: { ...ENV, AGENTHUB_MODE: 'interactive' }, fetchImpl: h.fetchImpl, servers: [], sleep: () => new Promise(next => setTimeout(next, 5)) });
  const wait = async until => { for (let i = 0; i < 1000 && !until(); i++) await new Promise(next => setTimeout(next, 2)); assert.ok(until()); };
  const main = [run('bash', { command: 'a' }, 'main'), run('bash', { command: 'b' }, 'main')].map(call => assert.rejects(call, /not approved/));
  const background = run('bash', { command: 'c' }, 'sub-agent');
  await wait(() => number === 3);
  run.turnEnded('main');
  await Promise.all(main);
  const withdrawn = () => h.calls.filter(c => c.pathname.endsWith('/expire')).map(c => c.pathname);
  assert.deepEqual(withdrawn().sort(), ['/permission/r1/expire', '/permission/r2/expire']);
  // The one in the background is still answered, and the next turn of the first session waits like any other.
  const next = run('bash', { command: 'd' }, 'main');
  await wait(() => number === 4);
  answer = { decision: 'allow' };
  await Promise.all([background, next]);
  assert.equal(withdrawn().length, 2);
  assert.deepEqual(h.told.filter(m => m.done).map(m => m.id).sort(), ['r1', 'r2', 'r3', 'r4']);
  assert.ok(h.told.filter(m => m.pid).every(m => m.pid === process.pid));
});

test('a call interrupted while the hub is away files no request later', async () => {
  const { createGate } = await gateModule;
  const calls = [];
  let run;
  const fetchImpl = async url => {
    const { pathname } = new URL(url);
    if (pathname === '/agenthub/turn') return { ok: true };
    calls.push(pathname.replace('/internal/sessions/s1', ''));
    return { ok: false, status: 503 };
  };
  run = createGate({ env: ENV, fetchImpl, servers: [], sleep: async () => { if (calls.length === 2) run.turnEnded('main'); } });
  await assert.rejects(run('bash', { command: 'a' }, 'main'));
  assert.deepEqual(calls, ['/agent-policy', '/agent-policy']);
});

test('an interrupted call is refused, whichever answer is on its way at that moment (#1095)', async () => {
  const { createGate } = await gateModule;
  const filed = { '/agent-policy': ['ask', 'ask'], '/permission': [{ id: 'r' }], '/permission/r': ['allow'] };
  // The request during which the person interrupts, counted from 1, and what may still follow it.
  for (const [name, at, routes, after] of [
    ['the first policy check', 1, { '/agent-policy': ['allow'] }, []],
    ['the filing, answered by a rule', 2, { '/agent-policy': ['ask', 'ask'], '/permission': ['allow'] }, []],
    ['the filing', 2, filed, ['/permission/r/expire']],
    ['the look at the decision', 3, filed, []],
    ['the last policy check', 4, filed, []],
    ['the end of the window', 4, { ...filed, '/permission/r': ['pending'], '/permission/r/expire': ['allow'] }, []],
    ['the report that the wait is over', 'done', filed, []]
  ]) {
    const calls = [], left = structuredClone(routes);
    let run;
    const fetchImpl = async (url, init) => {
      const pathname = new URL(url).pathname.replace('/internal/sessions/s1', ''), body = init.body && JSON.parse(init.body);
      const done = body?.event === 'approval-request' && body.done;
      if (pathname !== '/agenthub/turn') calls.push(pathname);
      if (at === 'done' ? done : calls.length === at && pathname !== '/agenthub/turn') run.turnEnded('main');
      if (pathname === '/agenthub/turn') return { ok: true };
      const answer = left[pathname]?.shift() ?? 'expired';
      return { ok: true, text: async () => JSON.stringify(typeof answer === 'string' ? { decision: answer } : answer) };
    };
    run = createGate({ env: { ...ENV, AGENTHUB_APPROVAL_POLLS: '1' }, fetchImpl, servers: [], sleep: () => new Promise(next => setTimeout(next, 1)) });
    await assert.rejects(run('bash', { command: 'ls' }, 'main'), /Blocked by the session policy/, name);
    assert.deepEqual(calls.slice(at === 'done' ? 4 : at), after, name);
  }
});
