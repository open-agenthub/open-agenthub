import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserSupervisor, viewerToken } from '../supervisor.mjs';
import { emptyBrowserState, launchBrowser } from './launch-browser.mjs';

test('a browser upload uses the selected input and website', {
  timeout: 60000, skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE
}, async t => {
  const clean = [];
  t.after(async () => { for (const step of clean.reverse()) await step(); });
  const cdpUrl = await launchBrowser(t, clean);
  const supervisor = new BrowserSupervisor({ cdpUrl, ...emptyBrowserState, leaseId: 'running', healthPort: 0 });
  await supervisor.start();
  clean.push(() => supervisor.shutdown());
  const endpoint = 'http://127.0.0.1:' + supervisor.healthServer.address().port;
  const headers = { 'X-Browser-Viewer': viewerToken('fixture'), 'X-Browser-Lease': 'running' };
  const page = async body => (await fetch(endpoint + '/page', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  })).json();
  const { clientId } = await page({ action: 'open' });
  const tab = supervisor.context.pages()[0];
  await tab.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<input type=file><input>' }));
  const snapshot = async url => {
    await tab.goto(url);
    return (await page({ clientId, action: 'snapshot' })).value.elements;
  };
  const call = async (ref, site, lease = 'running') => {
    const meta = Buffer.from(JSON.stringify({ clientId, ref, site, name: 'data.csv' })).toString('base64');
    const response = await fetch(endpoint + (site ? '/upload/file' : '/upload/field'), {
      method: 'POST', headers: { ...headers, 'X-Browser-Lease': lease, 'X-Browser-Upload': meta },
      body: site ? 'one,two' : undefined
    });
    return response.ok ? response.json() : response.status;
  };
  const site = 'https://docs.example.com';
  const [file, text] = await snapshot(site);
  assert.deepEqual(await call(file.ref), { site });
  assert.equal((await call(text.ref)).error, 'browser_upload_field');
  assert.equal(await call(file.ref, site, 'old'), 409);
  assert.equal((await call(file.ref, site + ':8443')).error, 'stale_browser_reference');
  assert.equal(await tab.locator('input').first().evaluate(field => field.files.length), 0);
  assert.equal((await call(file.ref, site)).uploaded, true);
  assert.deepEqual(await tab.locator('input').first().evaluate(async field =>
    [field.files[0].name, await field.files[0].text()]), ['data.csv', 'one,two']);
  const [plain] = await snapshot('http://docs.example.com:8080');
  assert.equal((await call(file.ref, site)).error, 'stale_browser_reference');
  assert.equal((await call(plain.ref)).error, 'browser_upload_https');
  const [local] = await snapshot('http://127.0.0.1:8123');
  assert.equal((await call(local.ref)).site, 'http://127.0.0.1:8123');
});
