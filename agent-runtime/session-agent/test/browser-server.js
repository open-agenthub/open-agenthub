'use strict';
// Starts the real browser MCP server over stdio, with a stand-in for the hub.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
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
    body &&= JSON.parse(body);
    requests.push({ path: request.url, method: request.method, body, run: request.headers['x-agent-run'] });
    const { status, value } = answer(request, body);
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

module.exports = { connect };
