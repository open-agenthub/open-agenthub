'use strict';

const HOME = require('./own-home');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createChatHarness, tick } = require('./common-server-harness');

const env = { HOME, AGENTHUB_CALLBACK_URL: 'https://example.com/session', AGENTHUB_CALLBACK_TOKEN: 'fixture',
  AGENTHUB_MODEL_LAUNCH: 'launch', AGENTHUB_PROMPT: 'Explain these files' };

test('no attachments starts synchronously without a file request', () => {
  const agent = createChatHarness(env);
  assert.equal(agent.children.length, 1);
  assert.ok(!agent.requests.some(call => call.url.endsWith('/start-files')));
});

test('first turn waits for local bytes and hub confirmation, also after a lost reply', async () => {
  const file = { id: 'a'.repeat(32), name: 'chart.png', size: 12, mimeType: 'image/png' };
  const again = [];
  let reads = 0;
  const replies = [];
  const agent = createChatHarness({ ...env, AGENTHUB_WAIT_FOR_FILES: '1' }, {}, {
    setTimeout(fn, ms) { if (ms === 2000) again.push(fn); else fn(); },
    fetchResponse(url, options) {
      if (!url.endsWith('/start-files')) return;
      assert.equal(options.headers['X-Agent-Launch'], 'launch');
      if (options.method === 'GET') return ++reads === 1 ? { status: 204 } :
        { status: 200, json: async () => ({ revision: 'r', files: [file, { name: 'notes.txt' }] }) };
      replies.push(JSON.parse(options.body));
      return { status: replies.length === 2 ? 503 : 204 };
    }
  });
  await tick();
  assert.equal(agent.children.length, 0);
  await again.shift()();
  assert.deepEqual(replies, [{ revision: 'r', failedId: file.id }]);
  agent.materializer.materializeResult = [{ ...file, localPath: '/files/chart.png' }];
  await again.shift()();
  assert.equal(agent.children.length, 0);
  await again.shift()();
  assert.equal(agent.children.length, 1);
  await tick();
  assert.ok(agent.requests.some(r => r.url.endsWith('/agent-state') && JSON.parse(r.options.body).firstTurn));
  const first = JSON.parse(agent.children[0].stdinWrites[0]).message.content[0].text;
  assert.match(first, /local path "\/files\/chart.png"/);
  assert.match(first, /Files missing at start.*notes.txt/);
  assert.ok(first.endsWith(env.AGENTHUB_PROMPT));
});

test('both storage paths have readable bytes before the first turn', async t => {
  const fs = require('node:fs/promises');
  const { join } = require('node:path');
  const { Readable } = require('node:stream');
  const { LocalFileStore } = require('../../files/local-store');
  const { AttachmentMaterializer } = require('../../files/materialize');
  const { waitForStartFiles } = require('../../common/start-files');
  const root = await fs.mkdtemp(join(require('node:os').tmpdir(), 'start-files-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const store = new LocalFileStore({ root });
  const files = ['Pod', 'S3'].map((storageKind, i) => {
    const id = String(i).repeat(32);
    const name = i + '.txt';
    return { id, name, size: 3, locator: id + '/' + name, storageKind, sessionId: 's', state: 'Ready', mimeType: 'text/plain' };
  });
  await store.put(files[0].id, files[0].name, Readable.from([Buffer.from('one')]), 3);
  const materializer = new AttachmentMaterializer({ store, env: { ...env, AGENTHUB_SESSION_ID: 's' },
    fetch: async (url, init) => url.endsWith('/materialize') ? Response.json(files.filter(f => JSON.parse(init.body).fileIds.includes(f.id))) :
      new Response('two', { headers: { 'Content-Length': '3' } }) });
  let first;
  await waitForStartFiles({ materializer, stopped: () => false, later: assert.fail,
    fetch: async (_, request) => request.method === 'GET' ? Response.json({ revision: 'r', files }) : new Response(null, { status: 204 }),
    format: records => records.map(file => require('node:fs').readFileSync(file.localPath, 'utf8')),
    launch: values => { first = values; } });
  assert.deepEqual(first, ['one', 'two']);
});

test('all provider commands receive the prompt on the first launch after a wait', async () => {
  const file = { id: 'b'.repeat(32), name: 'chart.png', size: 12, mimeType: 'image/png' };
  const providers = [
    require('../../claude/driver'), require('../../codex/driver'), require('../../cursor/driver'),
    require('../../openclaw/driver'), require('../../opencode/driver')
  ];
  const { createHarness } = require('./common-server-harness');
  for (const driver of providers) for (const mode of ['interactive', 'autonomous']) {
    const agent = createHarness({ ...env, AGENTHUB_WAIT_FOR_FILES: '1', AGENTHUB_MODE: mode,
      AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1' }, { buildCommand: driver.buildCommand,
      // With a key for the program alone, its environment is a copy from before the wait.
      prepare: () => ({ childEnv: { SAMPLE_KEY: 'k' } }) }, {
      fetchResponse(url, options) {
        if (url.endsWith('/start-files')) return options.method === 'GET'
          ? { status: 200, json: async () => ({ revision: 'r', files: [file] }) } : { status: 204 };
      }
    });
    agent.materializer.materializeResult = [{ ...file, localPath: '/files/chart.png' }];
    await tick();
    assert.equal(agent.spawns.length, 1, driver.name);
    const work = agent.requests.find(r => r.url.endsWith('/agent-state'));
    assert.equal(work?.options.headers['X-Agent-Launch'], 'launch', driver.name);
    assert.equal(JSON.parse(work.options.body).firstTurn, true, driver.name);
    assert.equal(JSON.parse(work.options.body).state, 'working', driver.name);
    const { args, options: { env: started } } = agent.spawns[0];
    assert.equal(started.SAMPLE_KEY, 'k');
    const onStdin = driver.name === 'OpenCode' && mode === 'autonomous';
    const prompts = (onStdin ? [started.AGENTHUB_PROMPT] : args).filter(arg => arg.includes(env.AGENTHUB_PROMPT));
    assert.equal(prompts.length, 1, driver.name);
    assert.ok(prompts[0].includes('"/files/chart.png"'));
  }
});

test('one transient read retries locally and a failed launch reports a failed session', async () => {
  const file = { id: 'b'.repeat(32), name: 'chart.png', size: 12 };
  const delays = [], replies = [];
  const { createHarness } = require('./common-server-harness');
  const h = createHarness({ ...env, AGENTHUB_WAIT_FOR_FILES: '1' },
    { buildCommand() { throw new Error('spawn failed'); } }, {
      setTimeout(fn, ms) { if (ms === 5000) delays.push(ms); fn(); },
      fetchResponse(url, options) {
        if (!url.endsWith('/start-files')) return;
        if (options.method === 'GET') return Response.json({ revision: 'r', files: [file] });
        replies.push(JSON.parse(options.body));
        return { status: 204 };
      }
    });
  let attempts = 0;
  h.materializer.materialize = async () => {
    if (++attempts === 1) throw new Error('retry');
    return [{ ...file, localPath: '/files/chart.png' }];
  };
  await tick();
  await tick();
  assert.deepEqual(delays, [5000]);
  assert.deepEqual(replies, [{ revision: 'r' }]);
  await require('./common-server-harness').until(() => h.exits.length, 'no reported exit');
  assert.deepEqual(h.exits, [1]);
  assert.ok(!h.requests.some(r => r.url.endsWith('/agent-state') && JSON.parse(r.options.body).firstTurn));
});

test('waiting refuses terminal input, chat and queued messages without starting a provider', async () => {
  const { FakeSocket, requestHttp, createHarness } = require('./common-server-harness');
  for (const create of [createHarness, createChatHarness]) {
    const h = create({ ...env, AGENTHUB_WAIT_FOR_FILES: '1' }, {}, { setTimeout() {} });
    const socket = new FakeSocket();
    h.runtime.webSocketServer.connect(socket, '/');
    for (const message of [{ type: 'input', data: 'test' }, { type: 'chat', text: 'test' }, { type: 'stop' }]) {
      socket.emit('message', JSON.stringify(message));
      assert.match(socket.sent.at(-1), /waiting_for_files/);
    }
    for (const route of ['model', 'context-clear']) {
      const result = await requestHttp(h, 'POST', '/agenthub/' + route, { 'X-Agent-Token': 'fixture' }, '{}');
      assert.ok([400, 409].includes(result.status));
    }
    for (const priority of [true, false]) {
      const sent = await requestHttp(h, 'POST', '/agenthub/messages', { 'X-Agent-Token': 'fixture' },
        JSON.stringify({ body: 'test', priority }));
      assert.deepEqual(JSON.parse(sent.body), { delivered: 'unavailable', reason: 'waiting_for_files' });
    }
    assert.equal(h.spawns.length + h.children.length, 0);
  }
});

test('saved state uses each ordinary resume command, including the autonomous prompt', () => {
  const { createHarness } = require('./common-server-harness');
  for (const name of ['claude', 'codex', 'cursor', 'opencode', 'openclaw']) {
    const driver = require('../../' + name + '/driver');
    for (const mode of ['interactive', 'autonomous']) {
      const session = { ...env, AGENTHUB_RESUME: '1', AGENTHUB_STATE_RESTORED: '1',
        AGENTHUB_CLAUDE_SESSION_ID: 'ae34908e-4001-488b-a977-fb53ec251100', AGENTHUB_MODE: mode };
      const h = createHarness(session, { buildCommand: driver.buildCommand });
      assert.equal(h.spawns.length, 1, name);
      const { args, options } = h.spawns[0];
      const task = name === 'opencode' && mode === 'autonomous' ? [options.env.AGENTHUB_PROMPT] : args;
      assert.equal(task.includes(env.AGENTHUB_PROMPT), mode === 'autonomous', name);
      assert.ok(!h.requests.some(r => r.url.endsWith('/start-files')));
    }
  }
});

test('a sign-in wrapper and its in-pod credential restart keep the complete file prompt', async () => {
  const { createHarness, requestHttp } = require('./common-server-harness');
  const driver = require('../../claude/driver');
  const file = { id: 'a'.repeat(32), name: 'chart.png', size: 12, mimeType: 'image/png' };
  const h = createHarness({ ...env, AGENTHUB_CLAUDE_SIGN_IN: '1', AGENTHUB_WAIT_FOR_FILES: '1' },
    { buildCommand: driver.buildCommand }, {
      fetchResponse(url, options) {
        if (url.endsWith('/start-files')) return options.method === 'GET'
          ? Response.json({ revision: 'r', files: [file] }) : { status: 204 };
      }
    });
  h.materializer.materializeResult = [{ ...file, localPath: '/files/chart.png' }];
  await tick();
  assert.equal(h.spawns[0].cmd, 'bash');
  assert.match(h.spawns[0].args[0], /sign-in\.sh$/);
  assert.ok(!h.requests.some(r => r.url.endsWith('/agent-state')));
  const result = await requestHttp(h, 'PUT', '/agenthub/credentials',
    { 'X-Agent-Token': 'fixture', 'X-Agent-Provider': 'test', 'Content-Type': 'application/json' }, '{"token":"t"}');
  assert.equal(result.status, 202);
  h.terminals[0].emitExit({ exitCode: 0, signal: 0 });
  assert.equal(h.spawns.length, 2);
  for (const { args } of h.spawns)
    assert.ok(args.some(arg => arg.includes('/files/chart.png') && arg.endsWith(env.AGENTHUB_PROMPT)));
});

test('a cancelled drain continues polling and preserves the waiting terminal geometry', async () => {
  const { createHarness, requestHttp, FakeSocket } = require('./common-server-harness');
  const again = [];
  let ready = false;
  const h = createHarness({ ...env, AGENTHUB_STATE_PUT_URL: 'https://example.com/state', AGENTHUB_WAIT_FOR_FILES: '1' }, {}, {
    setTimeout(fn, ms) { if (ms === 2000) again.push(fn); else fn(); },
    fetchResponse(url, options) {
      if (url.endsWith('/start-files') && options.method === 'POST') return { status: 204 };
      if (url.endsWith('/start-files') && options.method === 'GET')
        return ready ? Response.json({ revision: 'r', files: [{ name: 'missing.txt' }] }) : { status: 204 };
    }
  });
  const socket = new FakeSocket();
  h.runtime.webSocketServer.connect(socket, '/');
  socket.emit('message', JSON.stringify({ type: 'resize', cols: 44, rows: 18 }));
  assert.ok(!socket.sent.some(line => line.includes('waiting_for_files')));
  await tick();
  const drain = method => requestHttp(h, method, '/agenthub/runtime-drain',
    { 'X-Agent-Token': 'fixture', 'X-Agent-Confirmed-Pause': '1' });
  assert.equal((await drain('POST')).status, 200);
  ready = true;
  await again.shift()();
  assert.equal(h.spawns.length, 0);
  assert.equal((await drain('DELETE')).status, 200);
  await again.shift()();
  assert.equal(h.spawns.length, 1);
  assert.equal(h.spawns[0].options.cols, 44);
  assert.equal(h.spawns[0].options.rows, 18);
});

test('only a polling runtime returns an unused release at the deadline', async () => {
  const { waitForStartFiles } = require('../../common/start-files');
  const reports = [];
  await waitForStartFiles({ stopped: () => false, later() {}, launch: assert.fail,
    fetch: async (_, request) => {
      if (request.method === 'GET') return Response.json({ revision: 'r', timedOut: true });
      reports.push(JSON.parse(request.body));
      return { status: 204 };
    } });
  assert.deepEqual(reports, [{ revision: 'r', stillWaiting: true }]);
});
