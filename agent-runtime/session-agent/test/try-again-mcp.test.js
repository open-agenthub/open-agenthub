'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// The image puts the servers and node_modules beside each other (as in context-clear-mcp.test.js).
const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'try-again-mcp-'));
test.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
for (const name of ['sessions', 'network']) fs.cpSync(path.resolve(__dirname, '../..', name), path.join(runtime, name), { recursive: true });
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(runtime, 'node_modules'), 'dir');

// The hub could not prepare a request's text. The agent must learn that asking again helps, and nothing
// else an answer says may reach it.
const CASES = [
  ['sessions', 'decision_request', { question: 'Go?', options: ['Yes'], waitMinutes: 0 }],
  ['sessions', 'secret_request', { name: 'TOKEN', waitMinutes: 0 }],
  ['network', 'port_request', { direction: 'egress', port: 5432, reason: 'The database.' }]
];

async function call(server, tool, input, status, body) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const hub = http.createServer((request, response) => {
    // agent_send looks the receiver up first.
    const found = tool === 'agent_send' && request.url.endsWith('/project-agents');
    response.writeHead(found ? 200 : status, { 'content-type': 'application/json' });
    response.end(found ? '[{"id":"s2","title":"Peer"}]' : body);
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [path.join(runtime, server, 'server.mjs')], stderr: 'ignore',
      env: { PATH: process.env.PATH, AGENTHUB_SESSION_ID: 's1', AGENTHUB_CALLBACK_TOKEN: 'token',
        AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${hub.address().port}/internal/sessions/s1` }
    }));
    const result = await client.callTool({ name: tool, arguments: input });
    return { isError: result.isError, text: result.content.map(part => part.text).join('') };
  } finally {
    await client.close();
    hub.closeAllConnections();
    hub.close();
  }
}

test('agent_send says that nothing was sent, and passes on what was replaced', async () => {
  const input = { to: 'Peer', message: 'hello' };
  const again = await call('sessions', 'agent_send', input, 503, '{"error":"temporarily_unavailable_try_again","message":"detail"}');
  assert.equal(again.isError, true);
  assert.match(again.text, /the message was not sent.*half a minute.*same input/s);
  assert.match((await call('sessions', 'agents_list', {}, 503, '{"error":"temporarily_unavailable_try_again"}')).text, /there is no list.*half a minute/s);
  assert.match((await call('sessions', 'session_create', { prompt: 'x' }, 503, '{"error":"temporarily_unavailable_try_again"}')).text, /no session was created.*half a minute/s);
  const child = await call('sessions', 'session_create', { prompt: 'x' }, 200, '{"id":"c1","note":"1 secret value was replaced by its name: TOKEN."}');
  assert.deepEqual(JSON.parse(child.text), { id: 'c1', note: '1 secret value was replaced by its name: TOKEN.' });
  const answer = { id: 'm1', to: 's2', deliveredVia: 'inbox', note: '1 secret value was replaced by its name: TOKEN.' };
  const sent = await call('sessions', 'agent_send', input, 200, JSON.stringify(answer));
  assert.deepEqual([sent.isError ?? false, JSON.parse(sent.text)], [false, answer]);
});

for (const [server, tool, input] of CASES) {
  test(`${tool} says when asking again helps, and only then`, async () => {
    const again = await call(server, tool, input, 503, '{"error":"temporarily_unavailable_try_again"}');
    assert.equal(again.isError, true);
    assert.match(again.text, /nobody was asked.*half a minute.*same input/s);
    for (const [status, body] of [[503, '{"error":"temporarily_unavailable_try_again: value"}'], [503, 'upstream value'], [500, '{"error":"temporarily_unavailable_try_again"}']]) {
      const other = await call(server, tool, input, status, body);
      assert.deepEqual(JSON.parse(other.text), { error: `${server}_backend_http_${status}` });
    }
  });
}
