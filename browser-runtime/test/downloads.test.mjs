import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { launchBrowser } from './launch-browser.mjs';
import { Download } from '../downloads.mjs';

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
    } else if (req.url === '/' || req.url === '/html') {
      res.setHeader('content-type', 'text/html');
      res.end(`<form action=/report method=post><button>Post</button></form>
        <a href=/html>Page</a><a href=/worker>Worker</a>
        <a download="file.csv" href="data:text/csv,content">Data</a>
        <a download="file.csv" id="blob">Blob</a>
        <button onclick="window.open('/one')">Popup</button>
        <button onclick="setTimeout(()=>location.href='/one',500)">Slow</button>
        <a href="/large">Large</a><a href="/one">One</a>
        <button onclick="window.open('/one');location.href='/two'">Two</button>
        <script>document.getElementById('blob').href=URL.createObjectURL(new Blob(['hello']))</script>`);
    } else {
      res.setHeader('content-disposition', 'attachment; filename="../invoice.csv"');
      res.setHeader('content-type', 'text/csv');
      res.write(req.method);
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
  async function click(label, startMs = 3000) {
    await page.goto(url);
    const download = new Download({ directory: tmpdir(), startMs, limit: 128 });
    const done = Promise.withResolvers();
    try {
      await download.arm(endpoint, page, async (file, stream) => {
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        done.resolve({ ...file, text: Buffer.concat(chunks).toString() });
      }, error => done.resolve({ error: error.message }));
      await page.getByText(label, { exact: true }).click({ noWaitAfter: true });
      return await done.promise;
    } finally { await download.close(); }
  }
  for (const [label, expected] of [['Post', 'POST end'], ['Worker', 'generated'], ['Popup', 'GET end'],
    ['Slow', 'GET end'], ['One', 'GET end'], ['Two', 'GET end'], ['Large', 'too_large'],
    ['Blob', 'page_generated_file'], ['Data', 'page_generated_file'], ['Page', 'download_not_started']]) {
    await t.test(label, async () => {
      const file = await click(label, label === 'Page' ? 350 : 3000);
      assert.equal(file.error ?? file.text, expected);
      if (label === 'Two') assert.equal(file.discarded, 1);
      if (label === 'Post') assert.equal(file.name, 'invoice.csv');
    });
  }
});
