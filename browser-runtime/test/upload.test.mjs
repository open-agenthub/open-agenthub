import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserSupervisor, viewerToken } from '../supervisor.mjs';
import { emptyBrowserState, launchBrowser } from './launch-browser.mjs';

test('a browser upload uses the selected input and website', {
  timeout: 90000, skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE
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
  await tab.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `<input type=file><input>
    <button onclick="picker.click()">Attach reports</button><input id="picker" hidden multiple type=file><label for="picker">Choose</label>` }));
  const snapshot = async url => {
    await tab.goto(url);
    return (await page({ clientId, action: 'snapshot' })).value.elements;
  };
  const call = async (meta, data, lease = 'running') => {
    const encoded = Buffer.from(JSON.stringify({ clientId, ...meta })).toString('base64');
    const response = await fetch(endpoint + (data ? '/upload/file' : '/upload/field'), {
      method: 'POST', headers: { ...headers, 'X-Browser-Lease': lease, 'X-Browser-Upload': encoded }, body: data
    });
    return response.ok ? response.json() : response.status;
  };
  const prepare = (control, count = 1) => call({ ref: control.ref, count });
  const entry = (name, value) => ({ name, size: Buffer.byteLength(value),
    sha256: createHash('sha256').update(value).digest('hex') });
  const site = 'https://docs.example.com';
  const [file, text, button, label] = await snapshot(site);
  const target = await prepare(file);
  assert.equal(target.site, site);
  const one = { ...target, files: [entry('data.csv', 'one,two')] };
  assert.equal((await prepare(text)).error, 'browser_upload_field');
  assert.equal((await prepare(file, 2)).error, 'browser_upload_field');
  assert.equal(await call(one, 'one,two', 'old'), 409);
  assert.equal((await call({ ...one, site: site + ':8443' }, 'one,two')).error, 'stale_browser_reference');
  assert.equal(await tab.locator('input').first().evaluate(field => field.files.length), 0);
  assert.equal((await call(one, 'one,two')).uploaded, true);
  assert.equal((await call(one, 'one,two')).error, 'stale_browser_reference');
  assert.deepEqual(await tab.locator('input').first().evaluate(async field =>
    [field.files[0].name, await field.files[0].text()]), ['data.csv', 'one,two']);
  const pair = { ...await prepare(button, 2), files: [entry('a.csv', 'ab'), entry('b.csv', 'cd')] };
  assert.equal(pair.label, 'Attach reports');
  assert.equal((await call(pair, 'abce')).error, 'browser_upload_changed');
  assert.equal(await tab.locator('#picker').evaluate(field => field.files.length), 0);
  assert.equal((await call(pair, 'abcd')).uploaded, true);
  assert.deepEqual(await tab.locator('#picker').evaluate(field => Promise.all(Array.from(field.files,
    async file => [file.name, await file.text()]))), [['a.csv', 'ab'], ['b.csv', 'cd']]);
  assert.equal((await prepare(label, 2)).label, 'Choose');
  const next = await prepare(file);
  const [plain] = await snapshot('http://docs.example.com:8080');
  assert.equal((await call({ ...one, ...next }, 'one,two')).error, 'stale_browser_reference');
  assert.equal((await prepare(plain)).error, 'browser_upload_https');
  const [local] = await snapshot('http://127.0.0.1:8123');
  assert.equal((await prepare(local)).site, 'http://127.0.0.1:8123');
  const bytes = Buffer.alloc(49 * 1024 * 1024);
  for (const count of [1, 2]) {
    const [, , attach] = await snapshot(site);
    const files = Array.from({ length: count }, (_, i) =>
      entry(i + '.bin', bytes.subarray(0, bytes.length / count)));
    assert.equal((await call({ ...await prepare(attach, count), files }, bytes)).uploaded, true);
    assert.deepEqual(await tab.locator('#picker').evaluate(field => Array.from(field.files, f => f.size)),
      files.map(f => f.size));
  }
  await tab.setContent(Array.from({ length: 70 }, (_, i) =>
    `<label for="f${i}">Field ${i}</label><input id="f${i}">`).join('') + '<button>Save all</button>');
  const form = (await page({ clientId, action: 'snapshot' })).value.elements;
  assert.equal(form.length, 71);
  assert.equal(form.at(-1).name, 'Save all');
});
