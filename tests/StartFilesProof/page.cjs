'use strict';
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT || '../../browser-runtime/node_modules/playwright-core');
const { mkdir } = require('node:fs/promises');
const { join } = require('node:path');
const [stage, out, selected] = process.argv.slice(2);

async function run(browser, width, colorScheme) {
  const height = width === 390 ? 844 : 900;
  const page = await browser.newPage({ viewport: { width, height }, colorScheme, hasTouch: width === 390 });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(10000);
  const puts = [], requests = [];
  let session, file;
  await page.route('**/api/**', async route => {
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
    if (path.endsWith('/start-files')) return json({ files: [{ spec: file, id: puts.length > 1 ? 'done' : null }] });
    if (path.endsWith('/start-files/0')) {
      puts.push(req.postDataBuffer().toString());
      if (puts.length === 1) return route.fulfill({ status: 503 });
      return json({});
    }
    return json(({ '/api/config': {}, '/api/agents/allowed': { agents: ['Claude'] }, '/api/credentials': {},
      '/api/session-defaults': {} })[path] || []);
  });
  await page.goto(process.env.UI + '/sessions');
  await page.locator('button[data-new-task]:visible,[data-phone-new]:visible').first().click();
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
    await shot('retry');
    for (const name of ['Retry', 'Start without the missing files', 'Delete']) {
      const box = await page.getByRole('button', { name, exact: true }).boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y + box.height <= height &&
        box.height >= (width === 390 ? 44 : 24), JSON.stringify({ name, box }));
    }
    assert.equal(file.name, 'meeting-notes.txt');
    assert.deepEqual(puts, ['Discuss the schedule']);
    await page.reload();
    await page.waitForFunction(() => indexedDB.databases().then(dbs => dbs.some(db => db.name === 'agenthub-start-files')));
    for (let i = 0; i < 80 && puts.length < 2; i++) await page.waitForTimeout(125);
    assert.deepEqual(puts, ['Discuss the schedule', 'Discuss the schedule']);
    assert.equal(requests.length, 1);
  }
  assert.deepEqual(errors, []);
  console.log(stage, width, colorScheme, rect, requests.length, puts.length);
  await page.close();
}

(async () => {
  await mkdir(out, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  try {
    for (const width of selected ? [Number(selected)] : [390, 1440]) for (const theme of ['light', 'dark']) await run(browser, width, theme);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
