'use strict';
// #975: a run that meets a sign-in, a code or a captcha ends as failed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const runtime = path.join(__dirname, '../..');

async function connect(mode, answer, use) {
  // As in the image: the servers beside node_modules.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-blocked-'));
  for (const dir of ['browser', 'common']) fs.cpSync(path.join(runtime, dir), path.join(root, dir), { recursive: true });
  fs.symlinkSync(fs.realpathSync(path.join(runtime, 'session-agent/node_modules')), path.join(root, 'node_modules'));
  const requests = [];
  const hub = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({ path: request.url, method: request.method, body: body && JSON.parse(body), run: request.headers['x-agent-run'] });
    const { status, value } = answer(request);
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  });
  await new Promise(done => hub.listen(0, '127.0.0.1', done));
  const client = new Client({ name: 'test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [path.join(root, 'browser/server.mjs')], stderr: 'ignore',
      env: { PATH: process.env.PATH, AGENTHUB_MODE: mode, AGENTHUB_RUN_UID: 'job-1', AGENTHUB_POD_UID: 'pod-1',
        AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${hub.address().port}/internal/sessions/s1`, AGENTHUB_CALLBACK_TOKEN: 'synthetic' }
    }));
    await use(client, requests);
  } finally {
    await client.close();
    hub.closeAllConnections();
    await new Promise(done => hub.close(done));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('browser_blocked tells the hub one of three words, and the run gets no browser again', async () => {
  let blocked = false;
  await connect('Scheduled', request => {
    if (request.url.endsWith('/blocked')) { blocked = true; return { status: 200, value: { blocked: true, site: 'example.com' } }; }
    return blocked ? { status: 409, value: { code: 'browser_run_blocked', error: 'x' } } : { status: 200, value: {} };
  }, async (client, requests) => {
    const { tools } = await client.listTools();
    const tool = tools.find(candidate => candidate.name === 'browser_blocked');
    assert.deepEqual(tool.inputSchema.properties.kind.enum, ['sign_in', 'code', 'captcha']);
    assert.match(tool.description, /only when the task itself cannot be done/);
    const free = await client.callTool({ name: 'browser_blocked', arguments: { kind: 'visit https://other.example' } }).catch(error => ({ isError: true, error }));
    assert.equal(free.isError, true);
    assert.equal(requests.length, 0);

    const answer = await client.callTool({ name: 'browser_blocked', arguments: { kind: 'code' } });
    assert.deepEqual(JSON.parse(answer.content[0].text), { blocked: true, site: 'example.com' });
    assert.deepEqual(requests, [{ path: '/internal/sessions/s1/browser/blocked', method: 'POST', body: { kind: 'code' }, run: 'job-1' }]);

    const later = await client.callTool({ name: 'browser_navigate', arguments: { url: 'https://example.com' } });
    assert.equal(later.isError, true);
    assert.match(later.content[0].text, /browser_run_blocked.*Finish with what you have done so far/);
  });
});

test('a session with a person has no browser_blocked', () => connect('Interactive', () => ({ status: 200, value: {} }), async client => {
  const { tools } = await client.listTools();
  assert.ok(tools.some(tool => tool.name === 'browser_stop'));
  assert.ok(!tools.some(tool => tool.name === 'browser_blocked'));
}));
