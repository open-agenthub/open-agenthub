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
  const { hubTools } = await gateModule;
  const hubTool = (...call) => hubTools(...call)[0];
  assert.deepEqual(hubTool('bash', { command: 'git status', description: 'x' }),
    { name: 'Bash', input: { command: 'git status' } });
  assert.deepEqual(hubTool('apply_patch', { patchText: '…' }), { name: 'Edit', input: {} });
  assert.deepEqual(hubTool('read', {}), { name: 'Read', input: {} });
});

test('MCP tools map to mcp__server__tool, longest server name first', async () => {
  const { hubTools } = await gateModule;
  const names = (tool, servers) => hubTools(tool, {}, servers).map(reading => reading.name);
  const servers = ['my', 'my-srv', 'bad name', 'a', 'a_b', 'apply'];
  assert.deepEqual(names('my-srv_say_hi', servers), ['mcp__my-srv__say_hi']);
  assert.deepEqual(names('my_tool', servers), ['mcp__my__tool']);
  assert.deepEqual(names('bad_name_x', servers), ['mcp__bad_name__x']);
  assert.deepEqual(names('a_b_run', servers), ['mcp__a_b__run', 'mcp__a__b_run']);
  assert.deepEqual(names('apply_patch', servers), ['Edit', 'mcp__apply__patch']);
  assert.deepEqual(names('unknown', servers), ['unknown']);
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

test('a joined tool name is held to every server it can belong to', async () => {
  const servers = ['a', 'a_b'];
  const judged = async (policy, permission = () => ({ decision: 'deny' })) => {
    const { h, run } = await gate({ '/agent-policy': ({ tool }) => ({ decision: policy[tool] }), '/permission': permission }, ENV, servers);
    const error = await run('a_b_run', {}).then(() => null, failure => failure.message);
    return { error, asked: h.calls.filter(call => call.pathname === '/permission').map(call => call.body.tool) };
  };
  const [long, short] = ['mcp__a_b__run', 'mcp__a__b_run'];
  assert.deepEqual(await judged({ [long]: 'allow', [short]: 'allow' }), { error: null, asked: [] });
  assert.match((await judged({ [long]: 'allow', [short]: 'deny' })).error, /^Blocked by the session policy/);
  assert.match((await judged({ [long]: 'deny', [short]: 'allow' })).error, /^Blocked by the session policy/);
  assert.match((await judged({ [long]: 'allow' })).error, /could not be reached/);
  assert.match((await judged({ [long]: 'allow', [short]: 'deny' })).error, /also allow mcp__a__b_run, or rename one of the servers/);
  const reason = 'Blocked by the session MCP sharing policy.';
  const shared = await gate({ '/agent-policy': ({ tool }) => ({ decision: tool === short ? 'deny' : 'allow', reason }) }, ENV, servers);
  await assert.rejects(shared.run('a_b_run', {}), error => error.message === 'Blocked by the session policy.');
  // The hub answers a stored "always allow" at once; it stands for its own reading only.
  const both = { [long]: 'ask', [short]: 'ask' };
  const always = allowed => ({ tool }) => ({ decision: allowed.includes(tool) ? 'allowAlways' : 'deny' });
  assert.deepEqual(await judged(both, always([long, short])), { error: null, asked: [long, short] });
  assert.match((await judged(both, always([long]))).error, /not approved/);
  assert.match((await judged(both, always([short]))).error, /not approved/);
  assert.deepEqual((await judged({ [long]: 'allow', [short]: 'ask' }, always([short]))).asked, [short]);
});

test('without the list of servers only tools that cannot be MCP tools run', async () => {
  const { h, run } = await gate({ '/agent-policy': { decision: 'allow' } }, ENV, async () => { throw new Error('no configuration'); });
  for (const tool of ['team_read', 'apply_patch', 'read_mcp_resource']) await assert.rejects(run(tool, {}), /list of MCP servers could not be read/);
  assert.equal(h.calls.length, 0);
  await run('bash', { command: 'ls' });
  await run('read', {});
});

test('an interruption between two readings of a joined name refuses the call', async () => {
  const { createGate } = await gateModule;
  const asked = [];
  const run = createGate({ env: ENV, servers: ['a', 'a_b'], sleep: async () => {}, fetchImpl: async (url, init) => {
    asked.push(JSON.parse(init.body).tool);
    if (asked.length === 1) run.turnEnded('s');
    return { ok: true, text: async () => JSON.stringify({ decision: 'allow' }) };
  } });
  await assert.rejects(run('a_b_run', {}, 's'));
  assert.deepEqual(asked, ['mcp__a_b__run']);
});
