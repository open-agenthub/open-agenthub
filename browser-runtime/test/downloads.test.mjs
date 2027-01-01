import { BrowserSupervisor, viewerToken } from '../supervisor.mjs';
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { BrowserPort } from '../browser-process.mjs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { launchBrowser } from './launch-browser.mjs';
import { PageText } from '../page-text.mjs';
import { BrowserDownloads, Download, filename } from '../downloads.mjs';

test('download labels are prepared before shortening', () => {
  for (const value of ['correct:horse?9', 'correct/horse-9', 'x'.repeat(130)]) {
    for (const label of [value, encodeURIComponent(value)]) {
      assert.equal(filename('report ' + label + '.csv', '', text => text.replaceAll(value, '[label]')), 'report [label].csv');
    }
  }
});

test('a click opens an inline invoice in a new tab', {
  timeout: 30000, skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE
}, async t => {
  const clean = [];
  t.after(async () => { for (const fn of clean.reverse()) await fn(); });
  const pdf = Buffer.from('%PDF-1.5\n%invoice\n%%EOF');
  const server = createServer((request, response) => {
    if (request.url === '/') {
      response.setHeader('content-type', 'text/html');
      response.end('<a href="/invoice.pdf" target="_blank">Invoice</a>');
    } else {
      response.setHeader('content-type', 'application/pdf');
      response.setHeader('content-disposition', 'inline; filename="invoice.pdf"');
      response.end(pdf);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  clean.push(() => { server.closeAllConnections(); server.close(); });
  const endpoint = await launchBrowser(t, clean);
  const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
  clean.push(() => browser.close());
  const page = browser.contexts()[0].pages()[0];
  await page.goto('http://127.0.0.1:' + server.address().port);
  const download = new Download({ directory: tmpdir(), startMs: 3000 });
  clean.push(() => download.close());
  const chunks = [];
  const done = Promise.withResolvers();
  await download.arm(endpoint, page, async (file, stream) => {
    for await (const chunk of stream) chunks.push(chunk);
    done.resolve(file);
  }, done.reject);
  await page.getByText('Invoice').click({ noWaitAfter: true });
  assert.equal((await done.promise).name, 'invoice.pdf');
  assert.deepEqual(Buffer.concat(chunks), pdf);
  await download.close();
  const tabs = (await (await fetch(endpoint + '/json/list')).json()).filter(target => target.type === 'page');
  assert.ok(tabs.some(tab => tab.url === page.url()));
  assert.ok(tabs.every(tab => tab.url !== ''));
  const next = await chromium.connectOverCDP(endpoint, { noDefaults: true, timeout: 5000 });
  await next.close();
});

test('one click captures only a file response', {
  timeout: 60000, skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE
}, async t => {
  const clean = [];
  t.after(async () => { for (const fn of clean.reverse()) await fn(); });
  const server = createServer((req, res) => {
    if (req.url === '/worker.js') {
      res.setHeader('content-type', 'text/javascript');
      res.end(`self.addEventListener('fetch', e => {
        if (new URL(e.request.url).pathname === '/worker') e.respondWith(new Response('generated', {
          headers: { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="worker.csv"' }
        }));
      });`);
    } else if (req.url === '/receipt') {
      res.setHeader('content-type', 'text/html');
      res.end('<p>Receipt</p><script>location.href="/one"</script>');
    } else if (req.url === '/' || req.url === '/html') {
      res.setHeader('content-type', 'text/html');
      res.end(`<form action=/report method=post><button>Post</button></form>
        <a href="/receipt" target="_blank">Receipt</a>
        <button>Menu</button>
        <a href=/oversize target="_blank">Oversize</a>
        <a href=/pending target="_blank">Pending</a>
        <a href=/pending target="_blank">Cancel</a>
        <a href=/named download="report correct:horse?9.csv">Named</a>
        <a href=/header>Header</a>
        <iframe srcdoc="<a href='/one'>Embedded</a>"></iframe>
        <a href=/short>Short</a><form action=/cut method=post><button>Cut</button></form>
        <button onclick="document.body.appendChild(document.createElement('iframe')).src='/one'">Frame</button>
        <a href=/html>Page</a><a href=/worker>Worker</a>
        <a download="file.csv" href="data:text/csv,content">Data</a>
        <a download="large.csv" href="data:text/csv,${'x'.repeat(129)}">LargeData</a>
        <a download="large.csv" id="largeblob">LargeBlob</a>
        <script>document.getElementById('largeblob').href=URL.createObjectURL(new Blob(['x'.repeat(129)]))</script>
        <a download="report correct:horse?9.csv" id="blob">Blob</a>
        <button onclick="window.open('/one')">Popup</button>
        <button onclick="setTimeout(()=>location.href='/one',500)">Slow</button>
        <a href="/partial">Partial</a><a href="/large">Large</a><a href="/one">One</a>
        <button onclick="window.open('/one');location.href='/two'">Two</button>
        <script>document.getElementById('blob').href=URL.createObjectURL(new Blob(['hello']))</script>`);
    } else {
      if (req.url === '/pending') return;
      if (req.url === '/oversize') {
        res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': 60 * 1024 * 1024 });
        return res.write('%PDF-1.6');
      }
      if (req.url === '/named') return res.end('named');
      if (req.url === '/header') {
        res.setHeader('content-disposition', 'attachment; filename=report correct;horse-9.csv');
        return res.end('header');
      }
      res.setHeader('content-disposition', 'attachment; filename="../invoice.csv"');
      res.setHeader('content-type', 'text/csv');
      if (['/short', '/cut'].includes(req.url)) {
        if (req.url === '/short') res.setHeader('content-length', 80);
        res.write('start');
        return setTimeout(() => res.destroy(), 150);
      }
      res.write(req.method);
      if (req.url === '/partial') return;
      res.end(req.url === '/large' ? '0123456789'.repeat(100) : ' end');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  clean.push(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const endpoint = await launchBrowser(t, clean);
  const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
  clean.push(() => browser.close());
  const page = browser.contexts()[0].pages()[0];
  await page.goto(url);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/worker.js');
    await navigator.serviceWorker.ready;
  });
  async function click(label, startMs = 3000, armed = () => {}) {
    await page.bringToFront();
    await page.goto(url);
    const download = new Download({ directory: tmpdir(), startMs, limit: 128 });
    const done = Promise.withResolvers();
    download.viewer = ['Menu', 'Embedded'].includes(label);
    const labels = new PageText();
    for (const value of ['correct:horse?9', 'correct;horse-9']) labels.remember(value, 'label', [url]);
    download.mask = text => labels.filename(url, text);
    let name;
    download.onClaim = file => { name = file.name; };
    try {
      await download.arm(endpoint, page, async (file, stream) => {
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        done.resolve({ ...file, text: Buffer.concat(chunks).toString() });
      }, error => done.resolve({ error: error.message, name }));
      await armed(download);
      const target = label === 'Embedded' ? page.frameLocator('iframe') : page;
      await target.getByText(label, { exact: true }).click({ noWaitAfter: true });
      if (label === 'Cancel') {
        for (let i = 0; i < 100 && !download.downloadPopups.size; i++)
          await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(download.downloadPopups.size, 1);
        download.abort('cancelled');
      }
      if (label === 'Menu') await page.getByText('One', { exact: true }).click({ noWaitAfter: true });
      if (label === 'Page') {
        await page.waitForURL('**/html');
        await page.getByText('One', { exact: true }).click({ noWaitAfter: true });
      }
      return await done.promise;
    } finally { await download.close(); }
  }
  for (const [label, expected] of [['Post', 'POST end'], ['Worker', 'generated'], ['Popup', 'GET end'],
    ['Menu', 'GET end'], ['Embedded', 'GET end'], ['Oversize', 'too_large'], ['Cancel', 'cancelled'], ['Pending', 'download_not_started'],
    ['Named', 'named'], ['Header', 'header'],
    ['Receipt', 'GET end'], ['Frame', 'GET end'], ['Short', 'interrupted'], ['Cut', 'interrupted'], ['Slow', 'GET end'], ['One', 'GET end'], ['Two', 'GET end'], ['Large', 'too_large'],
    ['LargeBlob', 'too_large'], ['LargeData', 'too_large'], ['Blob', 'hello'], ['Data', 'content'], ['Page', 'download_not_started']]) {
    await t.test(label, async () => {
      const file = await click(label, ['Page', 'Pending'].includes(label) ? 500 : 3000);
      assert.equal(file.error ?? file.text, expected);
      if (['Oversize', 'Pending', 'Cancel', 'Two'].includes(label)) {
        const next = await chromium.connectOverCDP(endpoint, { noDefaults: true, timeout: 5000 });
        await next.close();
      }
      if (['Named', 'Header', 'Blob'].includes(label)) {
        assert.doesNotMatch(file.name, /correct|horse/);
        assert.ok(file.name.length <= 255);
      }
      if (label === 'Receipt')
        assert.ok(page.context().pages().some(tab => tab.url() === url + '/receipt'));
      if (label === 'Two') assert.equal(file.discarded, 1);
      if (label === 'Post') assert.equal(file.name, 'invoice.csv');
    });
  }

  await t.test('a later click is separate', async () => {
    // Use the identical two clicks in both modes, without racing a page timer.
    const result = await click('Menu', 3000, download => { download.viewer = false; });
    assert.equal(result.error, 'download_not_started');
  });
  await t.test('stopping in the middle removes the partial file', async () => {
    await page.goto(url);
    const transfer = new Download({ directory: tmpdir() });
    const result = Promise.withResolvers();
    await transfer.arm(endpoint, page, () => result.resolve('saved'), error => result.resolve(error.message));
    await page.getByText('Partial').click({ noWaitAfter: true });
    for (let i = 0; i < 100 && !(await readdir(transfer.folder)).length; i++)
      await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal((await readdir(transfer.folder)).length, 1);
    transfer.abort('interrupted');
    assert.equal(await result.promise, 'interrupted');
    await transfer.close();
    await assert.rejects(access(transfer.folder), { code: 'ENOENT' });
  });
  await t.test('a compatibility client changes its download folder', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'other-'));
    const port = new BrowserPort(0, Number(new URL(endpoint).port));
    await port.open();
    try {
      const forwarded = 'http://127.0.0.1:' + port.port;
      const version = await (await fetch(forwarded + '/json/version')).json();
      const other = new WebSocket(version.webSocketDebuggerUrl);
      await once(other, 'open');
      const file = await click('One', 3000, async () => {
        other.send(JSON.stringify({ id: 1, method: 'Browser.setDownloadBehavior', params: {
          behavior: 'allow', downloadPath: folder
        } }));
        const [reply] = await once(other, 'message', { signal: AbortSignal.timeout(3000) });
        assert.deepEqual(JSON.parse(reply.data), { id: 1, result: {} });
      });
      assert.equal(file.text, 'GET end');
      assert.deepEqual(await readdir(folder), []);
      other.close();
    } finally {
      await port.close();
      await rm(folder, { recursive: true, force: true });
    }
  });
});

test('cleanup retries a busy stage once per tick and stops when idle', async t => {
  const downloads = new BrowserDownloads({}, '/unused');
  t.after(() => downloads.shutdown());
  const warning = t.mock.method(console, 'warn', () => {});
  let attempts = 0;
  t.mock.method(downloads, 'stageEntries', async () => {
    if (++attempts < 3) throw Object.assign(new Error(), { code: 'EBUSY' });
    return [];
  });
  await downloads.clearStage();
  await t.waitFor(() => assert.equal(attempts, 3), { timeout: 5000 });
  assert.equal(warning.mock.callCount(), 1);
  assert.equal(downloads.timer, undefined);
});

test('a cleanup already listing the stage protects the current transfer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = await mkdtemp(join(root, 'stage-'));
  const downloads = new BrowserDownloads({}, directory);
  const old = await mkdtemp(join(directory, 'click-'));
  const current = await mkdtemp(join(directory, 'click-'));
  const outside = join(root, 'keep');
  await writeFile(outside, 'keep');
  await symlink(outside, join(old, 'link'));
  await symlink(root, join(directory, 'click-abcdef'));
  const listed = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const list = downloads.stageEntries.bind(downloads);
  const calls = t.mock.method(downloads, 'stageEntries', async () => {
    const entries = await list();
    listed.resolve();
    await resume.promise;
    return entries;
  });
  const sweep = downloads.clearStage();
  await listed.promise;
  await downloads.clearStage();
  assert.equal(calls.mock.callCount(), 1);
  // Reuse a listed name to exercise the decision at removal time.
  await rm(current, { recursive: true });
  await mkdir(current);
  downloads.active = { capture: { folder: current } };
  await writeFile(join(current, 'reading'), 'export');
  resume.resolve();
  await sweep;
  assert.equal(await readFile(join(current, 'reading'), 'utf8'), 'export');
  await access(outside);
  await access(join(directory, 'click-abcdef'));
  await assert.rejects(access(old), { code: 'ENOENT' });
});

test('the viewer and the agent share one slot and stream through the lease callback', {
  timeout: 90000, skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE
}, async t => {
  const clean = [];
  t.after(async () => { for (const fn of clean.reverse()) await fn(); });
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html');
      res.end('<a href="/export">Export</a>');
    } else if (req.url === '/export') {
      res.setHeader('content-disposition', 'attachment; filename="orders.csv"');
      res.end('1,2,3');
    } else if (req.url === '/state/values') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ restricted: false, entries: [] }));
    } else {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      calls.push({ path: req.url, headers: req.headers, content: Buffer.concat(chunks).toString() });
      res.writeHead(204).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  clean.push(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const home = await mkdtemp(join(tmpdir(), 'browser-home-'));
  clean.push(() => rm(home, { recursive: true, force: true }));
  const directory = await mkdtemp(join(home, 'staging-'));
  const leftover = await mkdtemp(join(directory, 'click-'));
  const supervisor = new BrowserSupervisor({ cdpUrl: await launchBrowser(t, clean, home), token: 'fixture',
    preparationUrl: url + '/state/values', leaseId: 'running', healthPort: 0, downloadDirectory: directory });
  await supervisor.start();
  clean.push(() => supervisor.shutdown());
  await assert.rejects(access(leftover), { code: 'ENOENT' });
  const page = supervisor.context.pages()[0];
  await page.goto(url);
  const call = async body => (await fetch('http://127.0.0.1:' + supervisor.healthServer.address().port + '/page', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Browser-Viewer': viewerToken('fixture'),
      'X-Browser-Lease': 'running' }, body: JSON.stringify(body)
  })).json();
  const wait = async path => {
    for (let i = 0; i < 150 && !calls.some(c => c.path === path); i++) await new Promise(resolve => setTimeout(resolve, 30));
    const sent = calls.find(c => c.path === path);
    assert.ok(sent, 'expected callback ' + path);
    assert.equal(sent.headers['x-browser-token'], 'fixture');
    return sent;
  };
  await page.locator('a').click({ noWaitAfter: true });
  await wait('/state/downloads/missed');
  const { clientId } = await call({ action: 'open' });
  const ref = (await call({ clientId, action: 'snapshot' })).value.elements[0].ref;
  for (const shutdown of [true, false]) {
    // A shutdown ends its manager. Cancellation must leave the same one reusable.
    const downloads = shutdown ? new BrowserDownloads(supervisor, directory) : supervisor.downloads;
    const transferId = (shutdown ? '1' : '2').repeat(32);
    await mkdtemp(join(directory, 'click-'));
    const held = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const remove = downloads.removeFolder.bind(downloads);
    const paused = t.mock.method(downloads, 'removeFolder', async folder => {
      held.resolve();
      await resume.promise;
      await remove(folder);
    });
    const starting = downloads.start(page, transferId);
    await held.promise;
    const capture = downloads.active.capture;
    try {
      if (shutdown) await downloads.shutdown();
      else assert.deepEqual(await downloads.viewer({ action: 'cancelDownload', transferId }), { value: { cancelled: true } });
      assert.equal(downloads.active, undefined);
    } finally {
      resume.resolve();
      paused.mock.restore();
    }
    await assert.rejects(starting, /interrupted/);
    await wait('/state/downloads/' + transferId + '/fail/' + (shutdown ? 'interrupted' : 'cancelled'));
    assert.equal(capture.folder, undefined);
    assert.deepEqual(await readdir(directory), []);
  }
  const seeded = await mkdtemp(join(directory, 'click-'));
  const transferId = 'a'.repeat(32);
  assert.equal((await call({ action: 'armDownload', transferId })).value?.transferId, transferId);
  await assert.rejects(access(seeded), { code: 'ENOENT' });
  assert.equal((await call({ action: 'downloadClick', clientId, ref, transferId })).error, 'download_busy');
  assert.ok((await call({ action: 'cancelDownload', transferId })).value?.cancelled);
  await wait('/state/downloads/' + transferId + '/fail/cancelled');
  const checkIdle = async () => {
    const events = [];
    const record = progress => events.push(progress);
    supervisor.downloads.policy.on('Browser.downloadProgress', record);
    await page.locator('a').click({ noWaitAfter: true });
    for (let i = 0; i < 100 && !events.some(e => e.state !== 'inProgress'); i++)
      await new Promise(resolve => setTimeout(resolve, 25));
    supervisor.downloads.policy.off('Browser.downloadProgress', record);
    assert.equal(events.at(-1)?.state, 'canceled');
    const files = await readdir(home, { recursive: true });
    assert.deepEqual(files.filter(path => /\.(csv|crdownload)$/.test(path)), []);
  };
  await checkIdle();
  const socketId = 'd'.repeat(32);
  await call({ action: 'armDownload', transferId: socketId });
  const capture = supervisor.downloads.active.capture;
  capture.ws.close();
  await wait('/state/downloads/' + socketId + '/fail/interrupted');
  await capture.close();
  await checkIdle();
  for (const viewer of [false, true]) {
    const id = (viewer ? 'b' : 'c').repeat(32);
    const reply = await call({ action: viewer ? 'armDownload' : 'downloadClick', clientId, ref, transferId: id });
    assert.equal(reply.value?.transferId, id);
    if (viewer) await page.locator('a').click({ noWaitAfter: true });
    const file = await wait('/state/downloads/' + id);
    assert.equal(file.content, '1,2,3');
    assert.deepEqual(JSON.parse(Buffer.from(file.headers['x-download-info'], 'base64')),
      { name: 'orders.csv', size: 5, site: url, discarded: 0 });
    for (let i = 0; i < 100 && supervisor.downloads.active; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(supervisor.downloads.active, undefined);
    await checkIdle();
  }

  const busy = join(directory, 'click-busy01');
  const remove = supervisor.downloads.removeFolder.bind(supervisor.downloads);
  const blocked = t.mock.method(supervisor.downloads, 'removeFolder', async folder => {
    if (folder === busy) throw Object.assign(new Error(), { code: 'EBUSY' });
    await remove(folder);
  });
  await mkdir(busy);
  const generated = 'e'.repeat(32);
  await page.evaluate(() => {
    const link = document.createElement('a');
    link.download = 'report.csv';
    link.href = URL.createObjectURL(new Blob(['export']));
    link.textContent = 'Generated';
    document.body.append(link);
  });
  await call({ action: 'armDownload', transferId: generated });
  await page.getByText('Generated').click();
  assert.equal((await wait('/state/downloads/' + generated)).content, 'export');
  for (let i = 0; i < 100 && supervisor.downloads.active; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(supervisor.downloads.active, undefined);
  await access(busy);
  blocked.mock.restore();
  const nextId = 'f'.repeat(32);
  await call({ action: 'armDownload', transferId: nextId });
  // The current folder must survive. Late work is gone within the cleanup window,
  // even when there is no further arm to clear the stage.
  const lateFile = async folder => {
    const ready = await mkdtemp(join(home, 'ready-'));
    await writeFile(join(ready, 'late'), 'export');
    await rename(ready, folder);
  };
  const current = supervisor.downloads.active.capture.folder;
  await lateFile(seeded);
  await t.waitFor(async () => assert.deepEqual(await readdir(directory), [basename(current)]), { timeout: 5000 });
  await call({ action: 'cancelDownload', transferId: nextId });
  await lateFile(current);
  await t.waitFor(async () => assert.deepEqual(await readdir(directory), []), { timeout: 5000 });
});

test('a viewer chooses an export in a portal hosted on a different site', {
  timeout: 30000, skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE
}, async t => {
  const clean = [];
  t.after(async () => { for (const fn of clean.reverse()) await fn(); });
  const server = createServer((req, res) => {
    if (req.url === '/export') {
      res.setHeader('content-type', 'text/csv');
      res.setHeader('content-disposition', 'attachment; filename="orders.csv"');
      return res.end('1,2,3');
    }
    res.setHeader('content-type', 'text/html');
    if (req.url === '/invoice') {
      res.setHeader('content-type', 'application/pdf');
      return res.end('%PDF-1.6\n%%EOF');
    }
    if (req.url === '/background') {
      return res.end('<a download="other.csv" href="data:text/csv,other">Other</a><script>document.querySelector("a").click()</script>');
    }
    if (req.url === '/portal')
      return res.end(`<button>Menu</button><a href="/export">Export</a><a href="/invoice">Invoice</a>
        <a download="script.csv" href="data:text/csv,generated">Data</a>
        <a download="file.pdf" id="pdf">Blob</a>
        <script>document.getElementById('pdf').href = URL.createObjectURL(new Blob(['%PDF-1.6'], {type:'application/pdf'}))</script>`);
    res.end(`<iframe src="http://localhost:${server.address().port}/portal"></iframe>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  clean.push(() => { server.closeAllConnections(); server.close(); });
  const endpoint = await launchBrowser(t, clean, undefined, ['--site-per-process']);
  const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
  clean.push(() => browser.close());
  const page = browser.contexts()[0].pages()[0];
  await page.goto('http://127.0.0.1:' + server.address().port);
  const portal = page.frameLocator('iframe').first();
  await t.test('a removed portal leaves no pending click', async () => {
    const download = new Download({ directory: tmpdir(), startMs: 2000 });
    download.viewer = true;
    const done = Promise.withResolvers();
    try {
      await download.arm(endpoint, page, () => done.resolve('saved'), error => done.resolve(error.message));
      await portal.getByText('Menu').click();
      await page.evaluate(() => document.querySelector('iframe').remove());
      await page.waitForTimeout(400);
      await page.evaluate(() => {
        const replacement = document.createElement('iframe');
        replacement.src = '/export';
        document.body.append(replacement);
      });
      assert.equal(await done.promise, 'download_not_started');
    } finally { await download.close(); }
    await page.reload();
  });
  const other = await page.context().newPage();
  await other.goto(page.url());
  const targets = await (await fetch(endpoint + '/json/list')).json();
  assert.ok(targets.some(tab => tab.type === 'iframe'));
  for (const [label, name, text] of [
    ['Export', 'orders.csv', '1,2,3'], ['Invoice', 'invoice.pdf', '%PDF-1.6\n%%EOF'],
    ['Data', 'script.csv', 'generated'], ['Blob', 'file.pdf', '%PDF-1.6']
  ]) {
    const download = new Download({ directory: tmpdir(), startMs: 10000 });
    download.viewer = true;
    const done = Promise.withResolvers();
    try {
      await download.arm(endpoint, page, async (file, stream) => {
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        done.resolve({ ...file, text: Buffer.concat(chunks).toString() });
      }, error => done.resolve({ error: error.message }));
      await other.frameLocator('iframe').getByText('Menu').click();
      await page.bringToFront();
      assert.ok(!download.clicked);
      await portal.getByText('Menu').click();
      if (label === 'Data') {
        await other.bringToFront();
        const outside = once(download.policy, 'Browser.downloadWillBegin', { signal: AbortSignal.timeout(3000) });
        await other.frameLocator('iframe').getByText('Blob').click({ noWaitAfter: true });
        assert.equal((await outside)[0].suggestedFilename, 'file.pdf');
        assert.ok(!download.claimed);
        await page.bringToFront();
      }
      if (label === 'Export') {
        const started = once(download.policy, 'Browser.downloadWillBegin', { signal: AbortSignal.timeout(3000) });
        await page.evaluate(port => {
          const frame = document.createElement('iframe');
          frame.src = 'http://localhost:' + port + '/background';
          document.body.append(frame);
        }, server.address().port);
        assert.equal((await started)[0].suggestedFilename, 'other.csv');
        assert.ok(!download.claimed);
      }
      await portal.getByText(label).click({ noWaitAfter: true });
      const result = await done.promise;
      assert.equal(result.error, undefined, label);
      assert.equal(result.name, name);
      assert.equal(result.text, text);
      assert.equal(result.site, 'http://localhost:' + server.address().port);
    } finally { await download.close(); }
  }
});

test('a portal can target an existing frame during a download', {
  timeout: 90000, skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE
}, async t => {
  const clean = [];
  t.after(async () => { for (const fn of clean.reverse()) await fn(); });
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/export') {
      res.setHeader('content-type', 'text/csv');
      res.setHeader('content-disposition', 'attachment; filename="orders.csv"');
      return res.end(req.method);
    }
    if (req.url === '/portal') return res.end(`<button>Menu</button>
      <a target="_top" href="/export">Top</a><a target="output" href="/export">Sibling</a>`);
    if (req.url === '/replacement') return res.end(`<a href="data:text/csv,other" download="other.csv">Other</a>
      <a href="/export">Fresh</a><script>document.querySelector("a").click()</script>`);
    res.end(`<iframe hidden name="output" id="output"></iframe>
      <iframe id="local" src="/portal"></iframe>
      <iframe id="foreign" src="http://localhost:${server.address().port}/portal"></iframe>
      <button onclick="document.getElementById('output').src='/export'">Hidden</button>
      <a target="output" href="/export">Named</a>
      <form method="post" target="output" action="/export"><button>Submit</button></form>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  clean.push(() => { server.closeAllConnections(); server.close(); });
  const endpoint = await launchBrowser(t, clean, undefined, ['--site-per-process']);
  const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
  clean.push(() => browser.close());
  const page = browser.contexts()[0].pages()[0];
  const url = 'http://127.0.0.1:' + server.address().port;
  for (const [frame, label] of [['', 'Hidden'], ['', 'Named'], ['', 'Submit'], ['local', 'Top'],
    ['local', 'Sibling'], ['foreign', 'Top'], ['local', 'Fresh'], ['foreign', 'Fresh']]) {
    await t.test((frame || 'page') + ' ' + label, async () => {
      await page.goto(url);
      const target = frame ? page.frameLocator('#' + frame) : page;
      const download = new Download({ directory: tmpdir(), startMs: 4000 });
      download.viewer = true;
      const done = Promise.withResolvers();
      try {
        await download.arm(endpoint, page, async (file, stream) => {
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          done.resolve({ ...file, text: Buffer.concat(chunks).toString() });
        }, error => done.resolve({ error: error.message }));
        if (label === 'Fresh') {
          await target.getByText('Menu').click();
          const started = once(download.policy, 'Browser.downloadWillBegin', { signal: AbortSignal.timeout(3000) });
          const child = await (await page.locator('#' + frame).elementHandle()).contentFrame();
          await child.goto(new URL('/replacement', child.url()).href);
          assert.equal((await started)[0].suggestedFilename, 'other.csv');
          assert.ok(!download.claimed);
        }
        await target.getByText(label).click({ noWaitAfter: true });
        const result = await done.promise;
        assert.equal(result.error, undefined);
        assert.equal(result.name, 'orders.csv');
        assert.equal(result.text, label === 'Submit' ? 'POST' : 'GET');
      } finally { await download.close(); }
    });
  }
});

test('a large generated file leaves no bytes and the next arm clears its directory', {
  timeout: 30000, skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE
}, async t => {
  const clean = [];
  t.after(async () => { for (const fn of clean.reverse()) await fn(); });
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<a download="bundle.zip">Export</a><script>
      document.querySelector('a').href=URL.createObjectURL(new Blob([new Uint8Array(55*1024*1024)]))
    </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  clean.push(() => { server.closeAllConnections(); server.close(); });
  const endpoint = await launchBrowser(t, clean);
  const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
  clean.push(() => browser.close());
  const page = browser.contexts()[0].pages()[0];
  await page.goto('http://127.0.0.1:' + server.address().port);
  const directory = await mkdtemp(join(tmpdir(), 'stage-'));
  clean.push(() => rm(directory, { recursive: true, force: true }));
  const transfer = new Download({ directory, startMs: 3000 });
  const done = Promise.withResolvers();
  await transfer.arm(endpoint, page, () => done.resolve('saved'), error => done.resolve(error.message));
  await page.getByText('Export').click({ noWaitAfter: true });
  assert.equal(await done.promise, 'too_large');
  await transfer.close();
  await new Promise(resolve => setTimeout(resolve, 3000));
  // Chromium can recreate the empty directory after cancellation. No bytes
  // may survive, and the next arm must remove even a late directory.
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    assert.equal(entry.name, basename(transfer.folder));
    assert.ok(entry.isDirectory());
    assert.deepEqual(await readdir(transfer.folder), []);
  }
  await mkdir(transfer.folder, { recursive: true });
  await new BrowserDownloads({}, directory).clearStage();
  const next = new Download({ directory });
  try {
    await next.arm(endpoint, page, assert.fail, assert.fail);
    assert.deepEqual(await readdir(directory), [basename(next.folder)]);
  } finally { await next.close(); }
});

test('a closing export dialog starts a download in its parent', {
  timeout: 45000, skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE
}, async t => {
  const clean = [];
  t.after(async () => { for (const fn of clean.reverse()) await fn(); });
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/embedded') {
      return res.end(`<button onclick="parent.postMessage('export','http://127.0.0.1:${server.address().port}')">Export</button>`);
    }
    if (req.url === '/dialog') return res.end('<button onclick="parent.startExport()">Export</button>');
    if (req.url === '/slow') return setTimeout(() => res.end('Waiting'), 3000);
    if (req.url === '/redirect') return setTimeout(() => {
      res.writeHead(302, { location: '/file' });
      res.end();
    }, 600);
    if (req.url === '/file') {
      res.setHeader('content-disposition', 'attachment; filename="orders.csv"');
      res.setHeader('content-type', 'text/csv');
      return setTimeout(() => res.end('1,2,3'), 2000);
    }
    const dialog = req.url === '/?message' ? 'http://localhost:' + server.address().port + '/embedded' : '/dialog';
    res.end(`<iframe src="${dialog}" id="dialog"></iframe><iframe hidden id="sink"></iframe>
      <script>
      addEventListener('message', event => {
        if (event.data !== 'export' || event.source !== document.querySelector('#dialog')?.contentWindow) return;
        document.querySelector('#dialog').remove();
        const result = document.createElement('iframe');
        result.src = '/file';
        document.body.append(result);
      });
      function startExport() {
        const remove = () => document.querySelector('#dialog').remove();
        const start = () => {
          if (location.search.includes('top')) location.href = '/file';
          else document.querySelector('#sink').src = '/file';
        };
        if (location.search === '?replace' || location.search === '?redirect') {
          remove();
          const sink = document.querySelector('#sink');
          sink.src = location.search === '?replace' ? '/slow' : '/redirect';
          if (location.search === '?replace') setTimeout(start, 600);
          return;
        }
        if (location.search.includes('first')) { remove(); start(); }
        else { start(); remove(); }
      }
      </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  clean.push(() => { server.closeAllConnections(); server.close(); });
  const endpoint = await launchBrowser(t, clean);
  const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
  clean.push(() => browser.close());
  const page = browser.contexts()[0].pages()[0];
  for (const mode of ['top-first', 'top-last', 'hidden-first', 'hidden-last', 'message', 'redirect', 'replace']) await t.test(mode, async () => {
    await page.goto('http://127.0.0.1:' + server.address().port + '/?' + mode);
    const transfer = new Download({ directory: tmpdir(), startMs: 5000 });
    transfer.viewer = true;
    const done = Promise.withResolvers();
    try {
      await transfer.arm(endpoint, page, async (file, stream) => {
        for await (const chunk of stream) assert.ok(chunk.length);
        done.resolve(file.name);
      }, error => done.resolve(error.message));
      await page.frameLocator('#dialog').getByText('Export').click({ noWaitAfter: true });
      assert.equal(await done.promise, mode === 'replace' ? 'download_not_started' : 'orders.csv');
    } finally { await transfer.close(); }
  });
});

test('a PDF opened by a page in a separate tab', {
  timeout: 60000, skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE
}, async t => {
  const clean = [];
  t.after(async () => { for (const fn of clean.reverse()) await fn(); });
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<button>Open</button><button>Menu</button><script>
      document.querySelector('button').onclick = () => {
        const mode = location.pathname;
        const url = URL.createObjectURL(new Blob(['%PDF-1.6\\n%%EOF'], {
          type: mode === '/html' ? 'text/html' : 'application/pdf'
        }));
        if (mode === '/delayed' || mode === '/later') {
          const tab = window.open('about:blank');
          setTimeout(() => { tab.location.href = url; }, mode === '/later' ? 1000 : 250);
        } else window.open(url);
        if (mode === '/revoked') URL.revokeObjectURL(url);
      };
    </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  clean.push(() => { server.closeAllConnections(); server.close(); });
  const endpoint = await launchBrowser(t, clean);
  const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
  clean.push(() => browser.close());
  const page = browser.contexts()[0].pages()[0];
  if (!await page.evaluate(() => navigator.pdfViewerEnabled)) return t.skip('requires the built-in PDF viewer');
  for (const mode of ['ordinary', 'armed', 'delayed', 'html', 'revoked', 'later']) await t.test(mode, async () => {
    await page.bringToFront();
    await page.goto('http://127.0.0.1:' + server.address().port + '/' + mode);
    const done = Promise.withResolvers();
    const transfer = new Download({ directory: tmpdir(), startMs: 4000 });
    transfer.viewer = mode === 'later';
    try {
      if (mode !== 'ordinary') {
        await transfer.arm(endpoint, page, async (file, stream) => {
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          done.resolve({ name: file.name, bytes: Buffer.concat(chunks).toString(), discarded: file.discarded });
        }, error => done.resolve({ error: error.message }));
      }
      await page.getByText('Open').click({ noWaitAfter: true });
      if (mode === 'later') {
        await page.bringToFront();
        await page.getByText('Menu').click();
      }
      if (mode === 'ordinary') {
        await new Promise(resolve => setTimeout(resolve, 500));
        assert.ok(browser.contexts()[0].pages().some(tab => tab.url().startsWith('blob:')));
      } else {
        const result = await done.promise;
        if (mode === 'html' || mode === 'later') assert.equal(result.error, 'download_not_started');
        else if (mode === 'revoked') assert.equal(result.error, 'page_generated_file');
        else assert.deepEqual(result, { name: 'document.pdf', bytes: '%PDF-1.6\n%%EOF', discarded: 0 });
      }
      assert.ok(browser.isConnected());
    } finally { if (mode !== 'ordinary') await transfer.close(); }
  });
});
