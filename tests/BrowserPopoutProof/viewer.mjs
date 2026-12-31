import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from '../../browser-runtime/node_modules/playwright-core/index.mjs';
import WebSocket from '../../frontend/node_modules/ws/wrapper.mjs';

for (const mode of ['control', 'view']) {
  const ws = new WebSocket('ws://127.0.0.1:8080/ws/sessions/popout/browser?access_token=popout-proof-key&' + mode,
    'binary', { origin: 'https://example.com', handshakeTimeout: 5000 });
  try {
    const [frame] = await once(ws, 'message', { signal: AbortSignal.timeout(10000) });
    assert.equal(frame.toString(), 'RFB 003.008\n');
    console.log(mode, 'connected');
  } finally { ws.terminate(); }
}

async function request(path, body, status = 204) {
  const response = await fetch('http://127.0.0.1:8080/api/sessions/popout/browser/' + path, {
    method: path === 'viewport' ? 'PUT' : 'POST',
    headers: { Authorization: 'Bearer popout-proof-key', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, status, path);
  if (status === 200) return response.json();
}

const browser = await chromium.connectOverCDP('http://127.0.0.1:9223');
try {
  const page = browser.contexts()[0].pages()[0];
  await page.setContent('<textarea autofocus></textarea><input type="file">');
  await request('viewport', { width: 1200, height: 800 });
  await page.waitForFunction(() => outerWidth === 1200 && outerHeight === 800);
  const field = page.locator('textarea');
  await field.focus();
  await request('clipboard/paste', { text: 'sample' });
  assert.equal(await field.inputValue(), 'sample');
  await field.selectText();
  assert.equal((await request('clipboard/copy', { cut: false }, 200)).text, 'sample');
  await request('dialog', {}, 200);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('input').click()]);
  await chooser.setFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('sample') });
  assert.equal(await page.locator('input').evaluate(input => input.files[0].name), 'sample.txt');
  console.log('resize, paste, copy, dialog and file selection passed');
} finally { await browser.close(); }
