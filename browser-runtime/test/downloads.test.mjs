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
  const download = new Download();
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
