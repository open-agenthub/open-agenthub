import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('session_create sends "without the repository\'s settings" to the hub and returns its reason', async () => {
  const bodies = [], answer = { id: 's', repositorySettings: false, repositorySettingsReason: 'not allowed' };
  const hub = http.createServer((req, res) => {
    let body = ''; req.on('data', part => { body += part; });
    req.on('end', () => { bodies.push(JSON.parse(body)); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(answer)); });
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'create-proof', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL('../server.mjs', import.meta.url))], stderr: 'pipe',
      env: { ...process.env, AGENTHUB_URL: `http://127.0.0.1:${hub.address().port}`, AGENTHUB_TOKEN: 'oah_protocol' }
    }));
    const result = await client.callTool({ name: 'session_create', arguments: { title: 'x', repositorySettings: false } });
    assert.deepEqual(JSON.parse(result.content[0].text), answer);
    await client.callTool({ name: 'session_create', arguments: { title: 'x' } });
    assert.deepEqual(bodies.map(body => body.repositorySettings), [false, undefined]);
  } finally {
    await client.close();
    await new Promise(resolve => hub.close(resolve));
  }
});
