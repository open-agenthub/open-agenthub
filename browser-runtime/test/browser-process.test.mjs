import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserProcess, BrowserPort } from '../browser-process.mjs';
import { BrowserSupervisor } from '../supervisor.mjs';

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
  await visit(old);
  await old.evaluate(() => { localStorage.setItem('status', 'first'); document.cookie = 'signed=in'; });
  const type = async () => {
    const response = await fetch('http://127.0.0.1:' + supervisor.healthServer.address().port + '/secret/type-v3', {
      method: 'POST', headers: { 'X-Browser-Lease': 'running' },
      body: JSON.stringify({ sites: [site], name: 'login', text: 'sample value' })
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await type(), { refused: 'reopen_page' });
  await closed;
  await assert.rejects(once(connect(), 'connect'), { code: 'ECONNREFUSED' });
  assert.equal(supervisor.context.pages().length, 1);
  const fresh = supervisor.context.pages()[0];
  assert.equal(fresh.url(), 'about:blank');
  await visit(fresh);
  assert.deepEqual(await fresh.evaluate(() => [document.cookie, localStorage.length]), ['signed=in', 0]);
  assert.equal((await type()).typed, true);
});
