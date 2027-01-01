import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserSupervisor, viewerToken } from '../supervisor.mjs';
import { emptyBrowserState, launchBrowser } from './launch-browser.mjs';

test('page tools keep tabs and references per client on the selected browser lease', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 90000
}, async t => {
  const cleanup = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const cdpUrl = await launchBrowser(t, cleanup);
  const supervisor = new BrowserSupervisor({ cdpUrl, ...emptyBrowserState, leaseId: 'running', healthPort: 0 });
  await supervisor.start();
  cleanup.push(() => supervisor.shutdown());
  const request = (body, lease = 'running') => fetch('http://127.0.0.1:' + supervisor.healthServer.address().port + '/page', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Browser-Viewer': viewerToken('fixture'), 'X-Browser-Lease': lease },
    body: JSON.stringify(body)
  });
  const page = async body => (await request(body)).json();
  assert.equal((await request({ action: 'open' }, 'previous')).status, 409);
  const { clientId } = await page({ action: 'open' });
  assert.ok(clientId);
  const tab = supervisor.context.pages()[0];
  await tab.setContent('<title>First</title><input placeholder="Name"><button onclick="alert(1)">Go</button>');
  const call = (action, data) => page({ action, clientId, ...data });
  const { value } = await call('snapshot');
  assert.equal(value.title, 'First');
  assert.equal(value.elements[0].name, 'Name');
  const ref = value.elements[0].ref;
  const other = await page({ action: 'open' });
  assert.notEqual(other.clientId, clientId);
  assert.equal((await page({ ...other, action: 'click', ref })).error, 'stale_browser_reference');
  assert.equal((await call('type', { ref, text: 'Ada', submit: false })).value.typed, ref);
  assert.equal(await tab.locator('input').inputValue(), 'Ada');
  assert.equal((await call('screenshot', { format: 'png', fullPage: false })).value.mimeType, 'image/png');
  const dialog = supervisor.context.waitForEvent('dialog', { timeout: 5000 });
  assert.equal((await call('click', { ref: value.elements[1].ref })).dialogPending, true);
  await (await dialog).dismiss();
  await call('tabs', { tab: 'new' });
  assert.equal((await call('click', { ref })).error, 'stale_browser_reference');
  assert.equal((await page({ ...other, action: 'snapshot' })).value.title, 'First');
  // The runner treats uncaught exceptions as test failures, so exercise the
  // process-level guard in a child with the real browser still running.
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const moduleUrl = new URL('../page-tools.mjs', import.meta.url).href;
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { PageTools } from '${moduleUrl}';
    const tools = new PageTools('${cdpUrl}');
    tools.guard();
    const open = () => tools.handle({ action: 'open' });
    const good = await open();
    for (const kind of ['throw', 'reject']) {
      const bad = await open();
      tools.clients.get(bad.clientId).session.snapshot = () => new Promise(() => {
        setImmediate(() => {
          if (kind === 'throw') throw new Error('fixture detail');
          Promise.reject(new Error('fixture detail'));
        });
      });
      const read = client => tools.handle({ ...client, action: 'snapshot' });
      if ((await read(bad)).error !== 'browser_connection_lost' ||
          (await read(bad)).error !== 'browser_connection_lost' ||
          !(await read(good)).value) process.exit(1);
    }
    tools.close();
    console.log("survived");
  `], { timeout: 30000 });
  assert.match(stdout, /survived/);
  assert.match(stderr, /uncaughtException/);
  assert.match(stderr, /unhandledRejection/);
  assert.doesNotMatch(stderr, /fixture detail/);
  assert.equal((await page({ ...other, action: 'snapshot' })).value.title, 'First');
  supervisor.pageTools.close();
  assert.equal((await call('snapshot')).error, 'browser_connection_lost');
});
