'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

test('browser tools fetch a completed transfer into Files once, without another click', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'download-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.symlinkSync(path.join(__dirname, '..', 'node_modules'), path.join(root, 'node_modules'));
  for (const dir of ['browser', 'common', 'files'])
    fs.cpSync(path.join(__dirname, '..', '..', dir), path.join(root, dir), { recursive: true });
  const transferId = 'a'.repeat(32);
  const fileId = 'b'.repeat(32);
  const row = { transferId, fileId, state: 'complete', discarded: 1, name: 'invoice.csv', size: 3 };
  let clicks = 0, reads = 0, failed = false;
  const backend = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const json = data => res.end(JSON.stringify(data));
    if (req.url.endsWith('/page') && input.action === 'open')
      return json({ clientId: 'one', pageVersion: 3 });
    if (req.url.endsWith('/downloads') && req.method === 'POST') {
      assert.equal(input.clientId, 'one');
      assert.equal(input.ref, 'e1-1');
      if (clicks === 1) { clicks++; return json({ error: 'browser_operation_failed' }); }
      if (clicks === 2) { res.statusCode = 404; return res.end(); }
      clicks++;
      return json({ value: { transferId } });
    }
    if (req.url.includes('/downloads')) return json({ downloads: [row] });
    if (req.url.endsWith('/files/materialize'))
      return json([{ id: fileId, name: row.name, sessionId: 's1', storageKind: 'S3', size: 3,
        mimeType: 'application/octet-stream', state: 'Ready' }]);
    if (req.url.endsWith('/content')) {
      if (!failed) { failed = true; return res.writeHead(503).end(); }
      reads++;
      return res.end('1,2');
    }
    return json({ phase: 'Running' });
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  t.after(() => backend.close());
  const client = new Client({ name: 'download-test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(root, 'browser', 'server.mjs')],
    env: { AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:' + backend.address().port + '/internal/sessions/s1',
      AGENTHUB_SESSION_ID: 's1', AGENTHUB_CALLBACK_TOKEN: 'test', AGENTHUB_FILE_ROOT: path.join(root, 'local') }
  }));
  t.after(() => client.close());
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  assert.deepEqual(await call('browser_click', { ref: 'e1-1', download: true }), { transferId });
  assert.deepEqual(await call('browser_download_status', {}), { downloads: [row] });
  const status = () => call('browser_download_status', { transferId });
  assert.equal((await status()).error, 'local_copy_failed');
  const ready = await status();
  assert.equal(ready.discarded, 1);
  assert.equal(fs.readFileSync(ready.localPath, 'utf8'), '1,2');
  assert.deepEqual(await status(), ready);
  assert.equal(clicks, 1);
  assert.equal(reads, 1);
  for (const version of ['old browser', 'old hub']) {
    const reply = await call('browser_click', { ref: 'e1-1', download: true });
    assert.equal(reply.error, 'browser_download_update', version);
  }
});
