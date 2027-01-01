import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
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
  const dataDirectory = await mkdtemp(join(tmpdir(), 'upload-proof-'));
  const root = join(dataDirectory, 'uploads');
  clean.push(() => rm(dataDirectory, { recursive: true, force: true }));
  await mkdir(root);
  await writeFile(join(root, 'previous'), 'old');
  const supervisor = new BrowserSupervisor({ dataDirectory, cdpUrl, ...emptyBrowserState, leaseId: 'running', healthPort: 0 });
  await supervisor.start();
  clean.push(() => supervisor.shutdown());
  await assert.rejects(stat(join(root, 'previous')), { code: 'ENOENT' });
  const retained = async count => {
    for (let i = 0; i < 100; i++) {
      if ((await readdir(root)).length === count) return;
      await sleep(20);
    }
    assert.equal((await readdir(root)).length, count);
  };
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
  await retained(0);
  for (const name of ['.', '..']) {
    assert.equal((await call({ ...one, files: [entry(name, 'x')] }, 'x')).error, 'browser_upload_changed');
  }
  assert.equal((await call(one, 'one,two')).uploaded, true);
  assert.equal((await call(one, 'one,two')).error, 'stale_browser_reference');
  assert.deepEqual(await tab.locator('input').first().evaluate(async field =>
    [field.files[0].name, await field.files[0].text()]), ['data.csv', 'one,two']);
  const pair = { ...await prepare(button, 2), files: [entry('a.csv', 'ab'), entry('b.csv', 'cd')] };
  assert.equal(pair.label, 'Attach reports');
  assert.equal((await call(pair, 'abce')).error, 'browser_upload_changed');
  await retained(1);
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
  await retained(0);
  const bytes = Buffer.alloc(50 * 1024 * 1024);
  bytes.fill(1, bytes.length / 2);
  const [, , attach] = (await page({ clientId, action: 'snapshot' })).value.elements;
  await tab.evaluate(() => {
    window.selections = [];
    document.querySelector('#picker').onchange = e => window.selections.push([...e.target.files]);
  });
  const expected = [];
  for (const count of [1, 2]) {
    const files = Array.from({ length: count }, (_, i) =>
      entry('report.csv', bytes.subarray(i * bytes.length / count, (i + 1) * bytes.length / count)));
    const meta = { ...await prepare(attach, count), files };
    const start = performance.now();
    assert.equal((await call(meta, bytes)).uploaded, true);
    t.diagnostic(count + ' file(s), 50 MiB including staging: ' + Math.round(performance.now() - start) + ' ms');
    expected.push(files);
  }
  await retained(2);
  for (const selection of await readdir(root)) {
    const directory = join(root, selection);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    for (const part of await readdir(directory)) {
      assert.equal((await stat(join(directory, part, 'report.csv'))).mode & 0o777, 0o600);
    }
  }
  assert.equal((await call({ ...await prepare(attach), files: [entry('one.csv', 'x')] }, 'x')).error,
    'browser_upload_full');
  await tab.evaluate(() => history.pushState({}, '', '#next'));
  await sleep(100);
  // A page may retain the first selection even after the input has changed.
  assert.deepEqual(await tab.evaluate(async () => {
    const result = [];
    for (const selection of window.selections) {
      const entries = [];
      for (const file of selection) {
        const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
        const sha256 = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
        entries.push({ name: file.name, size: file.size, sha256 });
      }
      result.push(entries);
    }
    return result;
  }), expected);
  await tab.reload();
  await retained(0);
  await tab.setContent(Array.from({ length: 70 }, (_, i) =>
    `<label for="f${i}">Field ${i}</label><input id="f${i}">`).join('') + '<button>Save all</button>');
  const form = (await page({ clientId, action: 'snapshot' })).value.elements;
  assert.equal(form.length, 71);
  assert.equal(form.at(-1).name, 'Save all');
  const [last] = await snapshot(site);
  assert.equal((await call({ ...one, ...await prepare(last) }, 'one,two')).uploaded, true);
  await retained(1);
  await tab.close();
  await retained(0);
  await supervisor.shutdown();
  await assert.rejects(stat(root), { code: 'ENOENT' });
});
