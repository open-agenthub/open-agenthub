import { emptyBrowserState } from './launch-browser.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import net from 'node:net';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserProcess, BrowserPort } from '../browser-process.mjs';
import { BrowserSupervisor, viewerToken } from '../supervisor.mjs';

const executable = process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE;
test('a later grant starts a fresh browser with the same cookies', {
  skip: !executable, timeout: 60000
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'browser-process-'));
  const launcher = new BrowserProcess(executable, ['--no-sandbox', '--no-first-run', '--disable-gpu'],
    directory, () => assert.fail('Unexpected exit'));
  const compatibility = new BrowserPort(0);
  const preparationUrl = 'https://example.com/values';
  const supervisor = new BrowserSupervisor({ launcher, compatibility, preparationUrl, leaseId: 'running',
    token: 'fixture', healthPort: 0, fetch: (url, options) => url === preparationUrl
      ? Response.json({ restricted: false, entries: [] }) : fetch(url, options) });
  t.after(async () => {
    await supervisor.shutdown();
    await rm(directory, { recursive: true, force: true });
  });
  const previous = process.env.AGENTHUB_BROWSER_LEASE_TOKEN;
  process.env.AGENTHUB_BROWSER_LEASE_TOKEN = 'fixture';
  try { await supervisor.start(); } finally {
    if (previous === undefined) delete process.env.AGENTHUB_BROWSER_LEASE_TOKEN;
    else process.env.AGENTHUB_BROWSER_LEASE_TOKEN = previous;
  }
  if (process.platform === 'linux') {
    const env = await readFile('/proc/' + launcher.child.pid + '/environ');
    assert.equal(env.includes('AGENTHUB_BROWSER_LEASE_TOKEN='), false);
  }
  const directories = async () => {
    if (process.platform !== 'linux') return {};
    const env = (await readFile('/proc/' + launcher.child.pid + '/environ', 'utf8')).split('\0');
    const paths = {};
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'TMPDIR']) {
      const value = env.find(entry => entry.startsWith(key + '='))?.slice(key.length + 1);
      assert.ok(value?.startsWith(launcher.profile + '/'), key);
      assert.equal((await stat(value)).mode & 0o777, 0o700);
      paths[key] = value;
    }
    return paths;
  };
  const previousPaths = await directories();
  for (const path of Object.values(previousPaths)) await writeFile(join(path, 'marker'), 'previous');
  const connect = () => net.connect(compatibility.port, '127.0.0.1');
  const existing = connect();
  await once(existing, 'connect');
  const closed = once(existing, 'close');
  const site = 'https://example.com';
  const old = supervisor.context.pages()[0];
  const visit = async page => {
    await page.route(site + '/**', route => route.fulfill({ contentType: 'text/html', body: '<input type=password>' }));
    await page.goto(site + '/');
    await page.locator('input').focus();
  };
  // A real loopback origin lets Chromium install a worker without contacting a site.
  const server = createServer(async (request, response) => {
    if (request.url === '/upload') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      response.end(Buffer.concat(chunks));
      return;
    }
    response.setHeader('Content-Type', request.url === '/worker.js' ? 'text/javascript' : 'text/html');
    response.end('');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const profile = launcher.profile;
  await supervisor.context.addInitScript(() => { window.exampleNote = 'first'; });
  await old.goto(origin);
  await old.evaluate(async () => {
    await navigator.serviceWorker.register('/worker.js');
    await navigator.serviceWorker.ready;
  });
  const state = page => page.evaluate(async () =>
    [window.exampleNote ?? null, (await navigator.serviceWorker.getRegistrations()).length]);
  assert.deepEqual(await state(old), ['first', 1]);
  await visit(old);
  await old.evaluate(() => { localStorage.setItem('status', 'first'); document.cookie = 'signed=in'; });
  const type = async () => {
    const response = await fetch('http://127.0.0.1:' + supervisor.healthServer.address().port + '/secret/type-v3', {
      method: 'POST', headers: { 'x-browser-viewer': viewerToken('fixture'), 'X-Browser-Lease': 'running' },
      body: JSON.stringify({ sites: [site], name: 'login', text: 'sample value' })
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const prepare = async () => (await fetch('http://127.0.0.1:' + supervisor.healthServer.address().port + '/secret/prepare-v3', {
    method: 'POST', headers: { 'x-browser-viewer': viewerToken('fixture'), 'X-Browser-Lease': 'running' }
  })).status;
  let stops = 0;
  const stop = launcher.stop.bind(launcher);
  launcher.stop = async () => {
    stops++;
    assert.equal(await old.locator('input').inputValue(), '');
    await assert.rejects(once(connect(), 'connect'), { code: 'ECONNREFUSED' });
    await stop();
  };
  assert.deepEqual(await Promise.all([prepare(), prepare()]), [202, 202]);
  assert.equal(stops, 1);
  launcher.stop = stop;
  await closed;
  await assert.rejects(once(connect(), 'connect'), { code: 'ECONNREFUSED' });
  assert.equal(supervisor.context.pages().length, 1);
  const fresh = supervisor.context.pages()[0];
  assert.equal(fresh.url(), 'about:blank');
  assert.notEqual(launcher.profile, profile);
  await assert.rejects(access(profile), { code: 'ENOENT' });
  for (const [key, path] of Object.entries(await directories())) {
    assert.notEqual(path, previousPaths[key]);
    await assert.rejects(access(previousPaths[key]), { code: 'ENOENT' });
    await assert.rejects(access(join(path, 'marker')), { code: 'ENOENT' });
  }
  await fresh.goto(origin);
  assert.deepEqual(await state(fresh), [null, 0]);
  await fresh.setContent('<input type=file>');
  const upload = join(directory, 'sample.txt');
  await writeFile(upload, 'sample upload');
  const [chooser] = await Promise.all([fresh.waitForEvent('filechooser'), fresh.locator('input').click()]);
  await chooser.setFiles(upload);
  assert.equal(await fresh.locator('input').evaluate(async input =>
    (await fetch('/upload', { method: 'POST', body: input.files[0] })).text()), 'sample upload');
  await visit(fresh);
  assert.deepEqual(await fresh.evaluate(() => [document.cookie, localStorage.length]), ['signed=in', 0]);
  assert.equal(await prepare(), 204);
  assert.equal((await type()).typed, true);
  await supervisor.shutdown();
  const next = new BrowserSupervisor({ launcher, compatibility, preparationUrl, leaseId: 'running',
    token: 'fixture', healthPort: 0, fetch: supervisor.fetch });
  try {
    await next.start();
    assert.equal(next.restricted, true);
    await assert.rejects(once(connect(), 'connect'), { code: 'ECONNREFUSED' });
  } finally { await next.shutdown(); }
});

test('a failed restart keeps access closed and cannot confirm preparation', async t => {
  const calls = [];
  const port = new BrowserPort(0);
  await port.open();
  const supervisor = new BrowserSupervisor({
    compatibility: { close: async () => { await port.close(); calls.push('closed'); } },
    launcher: { restrict: async () => calls.push('restricted'), stop: () => { throw new Error('test'); } },
    context: { cookies: async () => [] }, ...emptyBrowserState, leaseId: 'running'
  });
  supervisor.exposed = true;
  const request = { method: 'POST', url: '/secret/prepare-v3', headers: { 'x-browser-viewer': viewerToken('fixture'), 'x-browser-lease': 'running' } };
  const statuses = [];
  const response = { writeHead(code) { statuses.push(code); return this; }, end() {} };
  await supervisor.handleRequest(request, response);
  await supervisor.handleRequest(request, response);
  assert.deepEqual(statuses, [503, 503]);
  await assert.rejects(once(net.connect(port.port, '127.0.0.1'), 'connect'), { code: 'ECONNREFUSED' });
  assert.deepEqual(calls, ['closed', 'restricted']);
});
