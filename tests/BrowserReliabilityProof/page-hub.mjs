import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { emptyBrowserState, launchBrowser } from '../../browser-runtime/test/launch-browser.mjs';
import { BrowserSupervisor } from '../../browser-runtime/supervisor.mjs';

const require = createRequire(resolve('agent-runtime/session-agent/package.json'));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const root = mkdtempSync(join(tmpdir(), 'page-hub-'));
symlinkSync(resolve('agent-runtime/session-agent/node_modules'), join(root, 'node_modules'));
for (const dir of ['browser', 'common']) cpSync(resolve('agent-runtime', dir), join(root, dir), { recursive: true });
const cleanup = [];
const clients = [];
const callback = 'http://127.0.0.1:5189/internal/sessions/';
async function connect() {
  const client = new Client({ name: 'proof', version: '1' });
  clients.push(client);
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(root, 'browser/server.mjs')],
    env: { ...process.env, AGENTHUB_CALLBACK_URL: callback + 'first', AGENTHUB_CALLBACK_TOKEN: 'first' }
  }));
  return async (name, args = {}, failed = false) => {
    const start = performance.now();
    const result = await client.callTool({ name: 'browser_' + name, arguments: args });
    const text = result.content[0].text;
    console.log(name, Math.round(performance.now() - start), 'ms', Buffer.byteLength(text), 'bytes',
      result.isError ? text : 'ok');
    assert.equal(Boolean(result.isError), failed);
    return JSON.parse(text);
  };
}
async function start() {
  const cdpUrl = await launchBrowser({ diagnostic: console.log }, cleanup);
  const supervisor = new BrowserSupervisor({ cdpUrl, ...emptyBrowserState, leaseId: 'first' });
  await supervisor.start();
  cleanup.push(() => supervisor.shutdown());
  return supervisor;
}
async function stop() {
  while (cleanup.length) await cleanup.pop()();
}
let arrived;
const server = createServer((request, response) => {
  if (request.url === '/wait') return arrived();
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end(request.url === '/large' ? '<title>large</title>' +
    ('<button>' + '界'.repeat(300) + '</button>').repeat(100) + 'x'.repeat(1000000) :
    '<title>home</title><input placeholder="viewer">');
});
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const supervisor = await start();
  for (const [id, status] of [['first', 401], ['second', 502]]) {
    const response = await fetch(callback + id + '/browser/page', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Token': 'second' },
      body: JSON.stringify({ action: 'open' })
    });
    assert.equal(response.status, status);
  }
  const a = await connect();
  const b = await connect();
  await Promise.all([a('start'), b('start')]);
  await a('navigate', { url: base });
  await b('tabs', { action: 'new', url: base + '/large' });
  const viewer = supervisor.context.pages()[0];
  const [small, large] = await Promise.all([a('snapshot'), b('snapshot'), viewer.locator('input').fill('viewer edit')]);
  assert.equal(small.title, 'home');
  assert.equal(large.title, 'large');
  assert.equal(large.elements.length, 100);
  assert.equal(large.text.length, 12000);
  assert.ok(Buffer.byteLength(JSON.stringify(large)) > 65536);
  assert.equal(await viewer.locator('input').inputValue(), 'viewer edit');
  const stalled = new Promise(resolve => { arrived = resolve; });
  const waiting = b('navigate', { url: base + '/wait' }, true);
  await stalled;
  assert.equal((await a('snapshot')).title, 'home');
  assert.equal((await waiting).error, 'browser_action_timeout');
  const restarting = new Promise(resolve => { arrived = resolve; });
  const interrupted = b('navigate', { url: base + '/wait' }, true);
  await restarting;
  await stop();
  assert.equal((await interrupted).error, 'browser_connection_lost');
  await start();
  assert.equal((await b('navigate', { url: base })).title, 'home');
  console.log('PASS');
} finally {
  for (const client of clients) await client.close();
  await stop();
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
}
