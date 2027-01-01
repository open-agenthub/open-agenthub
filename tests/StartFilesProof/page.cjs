'use strict';
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT || '../../browser-runtime/node_modules/playwright-core');
const { mkdir } = require('node:fs/promises');
const { join } = require('node:path');
const [stage, out, selected] = process.argv.slice(2);

// Let a second tab finish signing out after the save starts but before its
// IndexedDB connection is handed to the application.
async function signOutDuringSave(browser) {
  const context = await browser.newContext();
  await context.route('**/blank', route => route.fulfill({ contentType: 'text/html', body: 'ok' }));
  const first = await context.newPage();
  const second = await context.newPage();
  for (const tab of [first, second]) await tab.goto(process.env.UI + '/blank');
  await first.evaluate(async () => {
    const { keepStart } = await import('/src/lib/start-blobs.js');
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (...args) => {
      indexedDB.open = open;
      const request = open(...args);
      request.addEventListener('success', event => {
        event.stopImmediatePropagation();
        window.releaseSave = () => request.onsuccess(event);
      }, true);
      return request;
    };
    window.saving = keepStart('one', 'k', [new File(['A'], 'a.txt')]);
  });
  await first.waitForFunction(() => !!window.releaseSave);
  await second.evaluate(async () => (await import('/src/lib/start-blobs.js')).clearStarts('one'));
  assert.ok(await first.evaluate(async () => {
    window.releaseSave();
    const result = await window.saving;
    const { findStart } = await import('/src/lib/start-blobs.js');
    const row = await findStart('one', 's', { createdSession: async () => ({ id: 's', waitingForFiles: {} }) });
    return result.cancelled && !row;
  }));
  await context.close();
}

// An aborted write rolls back the transaction. Reopen the database in a
// fresh document to verify that recovery does not depend on a tab's memory.
async function abortedReplacement(browser, invalidation) {
  const page = await browser.newPage();
  await page.route('**/blank', route => route.fulfill({ contentType: 'text/html', body: 'ok' }));
  await page.goto(process.env.UI + '/blank');
  const aborted = await page.evaluate(async invalidation => {
    const { keepStart, replaceStartFile } = await import('/src/lib/start-blobs.js');
    const original = new File(['A'], 'a.txt');
    const other = new File(['C'], 'c.txt');
    await keepStart('one', 'k', [original, other]);
    const target = invalidation ? IDBCursor.prototype : IDBObjectStore.prototype;
    const method = invalidation ? 'update' : 'put';
    const originalWrite = target[method];
    target[method] = function (...args) {
      const result = originalWrite.apply(this, args);
      (invalidation ? this.source : this).transaction.abort();
      return result;
    };
    try { await replaceStartFile('one', 'k', 0, new File(['B'], 'a.txt')); }
    catch { return true; }
    finally { target[method] = originalWrite; }
    return false;
  }, invalidation);
  assert.ok(aborted);
  await page.reload();
  const recovered = await page.evaluate(async () => {
    const { findStart, replaceStartFile } = await import('/src/lib/start-blobs.js');
    const api = { createdSession: async () => ({ id: 's', waitingForFiles: {} }) };
    const read = async () => Promise.all((await findStart('one', 's', api)).files.map(file => file?.text() ?? null));
    const before = await read();
    await replaceStartFile('one', 'k', 0, new File(['B'], 'a.txt'));
    return [before, await read()];
  });
  assert.deepEqual(recovered, [[null, 'C'], ['B', 'C']]);
  await page.close();
}

async function run(browser, width, colorScheme) {
  const height = width === 390 ? 844 : 900;
  const context = await browser.newContext({ viewport: { width, height }, colorScheme, hasTouch: width === 390 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(10000);
  const puts = [], requests = [];
  const canLeave = () => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  const countCopies = () => page.evaluate(async () => {
    if (!(await indexedDB.databases()).some(db => db.name === 'agenthub-start-files')) return 0;
    return new Promise((resolve, reject) => {
      const open = indexedDB.open('agenthub-start-files');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const count = open.result.transaction('starts').objectStore('starts').count();
        count.onsuccess = () => resolve(count.result);
        count.onerror = () => reject(count.error);
        open.result.close();
      };
    });
  });
  let session, file, stored = false, release;
  const held = new Promise(resolve => { release = resolve; });
  await page.context().route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = body => route.fulfill({ json: body });
    if (path === '/api/sessions/with-files') {
      requests.push(req.postDataJSON());
      assert.ok(req.headers()['idempotency-key']);
      [file] = requests[0].files;
      session = { id: 's1', title: 'Review notes', agent: 'Claude', phase: 'Running', mode: 'Interactive',
        waitingForFiles: { missing: 1, total: 1, deadline: new Date(Date.now() + 1800000).toISOString() } };
      return json(session);
    }
    if (path === '/api/sessions') return json(session ? [session] : []);
    if (path.includes('/created/')) return json(session);
    if (path.endsWith('/start-files')) return json({ files: [{ spec: file, id: stored ? 'done' : null }] });
    if (path.endsWith('/start-files/0')) {
      puts.push(req.postDataBuffer().toString());
      if (puts.length === 1) return route.fulfill({ status: 503 });
      await held;
      stored = true;
      return json({});
    }
    return json(({ '/api/config': {}, '/api/agents/allowed': { agents: ['Claude'] }, '/api/credentials': {},
      '/api/session-defaults': {} })[path] || []);
  });
  await page.goto(process.env.UI + '/sessions');
  await page.locator('button[data-new-task]:visible,[data-phone-new]:visible').first().click();
  if (stage === 'after') {
    await page.locator('.task-card input[type=file]').setInputFiles({
      name: 'discard.txt', mimeType: 'text/plain', buffer: Buffer.from('local')
    });
    await page.locator('[data-attachment]').waitFor();
    await page.locator('[data-new-cancel]').click();
    assert.ok(await canLeave());
    await page.locator('button[data-new-task]:visible,[data-phone-new]:visible').first().click();
    assert.equal(await page.locator('[data-attachment]').count(), 0);
    assert.equal(await countCopies(), 0);
  }
  await page.locator('textarea[data-new-task]').fill('Summarize these meeting notes and list the next steps.');
  if (stage === 'after') {
    await page.keyboard.press('Tab');
    const attach = page.locator('[data-composer-attach]');
    assert.ok(await attach.evaluate(el => el === document.activeElement && getComputedStyle(el).outlineStyle !== 'none'));
    const picker = page.waitForEvent('filechooser');
    await attach.press('Enter');
    await (await picker).setFiles({
      name: 'meeting notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Discuss the schedule')
    });
    await page.locator('[data-attachment]').waitFor();
    assert.equal(requests.length + puts.length, 0);
    for (const button of [attach, page.locator('[data-attachment-remove]')]) {
      const area = await button.boundingBox();
      const minimum = width === 390 ? 44 : 24;
      assert.ok(area.width >= minimum && area.height >= minimum, JSON.stringify(area));
    }
  }
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  const rect = await page.locator('[data-submit]').boundingBox();
  assert.ok(rect && rect.y >= 0 && rect.y + rect.height <= height, JSON.stringify(rect));
  const shot = name => page.screenshot({ path: join(out, name + '-' + width + '-' + colorScheme + '.png') });
  await shot(stage);
  if (stage === 'after') {
    await page.locator('[data-submit]').press('Enter');
    await page.getByRole('button', { name: 'Retry', exact: true }).waitFor();
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    const choose = page.getByRole('button', { name: 'Choose file for meeting-notes.txt' });
    await choose.waitFor();
    assert.match(await page.locator('.waiting').innerText(), /meeting-notes.txt \(20 B\)/);
    if (width === 390) assert.equal(await page.locator('[data-phone-bar] .phone-page').innerText(), 'Waiting for files');
    assert.equal(await countCopies(), 1);
    assert.ok(await canLeave());
    await shot('retry');
    for (const name of ['Retry', 'Start without the file', 'Delete', 'Choose file for meeting-notes.txt']) {
      const box = await page.getByRole('button', { name, exact: true }).boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y + box.height <= height &&
        box.height >= (width === 390 ? 44 : 32), JSON.stringify({ name, box }));
    }
    assert.equal(file.name, 'meeting-notes.txt');
    assert.deepEqual(puts, ['Discuss the schedule']);
    await choose.focus();
    const pick = page.waitForEvent('filechooser');
    await choose.press('Enter');
    await (await pick).setFiles({ name: 'different.txt', mimeType: 'text/plain', buffer: Buffer.from('abc') });
    await page.getByText(/Choose the original file/).waitFor();
    assert.ok(await choose.evaluate(el => el === document.activeElement));
    if (colorScheme === 'light') {
      await retry.focus();
      await retry.press('Enter');
    } else await page.reload();
    await page.waitForFunction(() => navigator.locks.query().then(info => info.held.some(lock => lock.name === 'start-files:s1')));
    if (colorScheme === 'light') assert.ok(await retry.evaluate(el => el === document.activeElement));
    // Open another tab while the first one owns the upload.
    const other = await page.context().newPage();
    await other.goto(page.url());
    await page.waitForFunction(() => navigator.locks.query().then(info => info.pending.some(lock => lock.name === 'start-files:s1')));
    assert.equal(puts.length, 2);
    release();
    await page.waitForFunction(() => navigator.locks.query().then(info => !info.held.some(lock => lock.name === 'start-files:s1')));
    assert.equal(await other.locator('.waiting [role=alert]').count(), 0);
    await other.close();
    await page.reload();
    await page.waitForFunction(() => indexedDB.databases().then(dbs => dbs.some(db => db.name === 'agenthub-start-files')));
    for (let i = 0; i < 80 && puts.length < 2; i++) await page.waitForTimeout(125);
    assert.deepEqual(puts, ['Discuss the schedule', 'Discuss the schedule']);
    assert.equal(requests.length, 1);
  }
  assert.deepEqual(errors, []);
  console.log(stage, width, colorScheme, rect, requests.length, puts.length);
  await context.close();
}

(async () => {
  await mkdir(out, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  try {
    if (stage === 'after') {
      await signOutDuringSave(browser);
      await abortedReplacement(browser, false);
      await abortedReplacement(browser, true);
    }
    for (const width of selected ? [Number(selected)] : [390, 1440]) for (const theme of ['light', 'dark']) await run(browser, width, theme);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
