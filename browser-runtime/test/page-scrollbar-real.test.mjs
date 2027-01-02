import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { takeCovered } from '../page-picture.mjs';
import { PageText } from '../page-text.mjs';
import { readPng } from '../png.mjs';
import { launchBrowser } from './launch-browser.mjs';

// Ten blue pixels at the right edge.
const PAGE = `<!doctype html><body style="margin:0"><div style="height:3000px;
  background:linear-gradient(to right,#fff calc(100% - 10px),#00f calc(100% - 10px))"></div>`;

test('real browser: a picture of the whole page has its right edge, and the scrollbar is back (#1183)', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 120_000,
}, async t => {
  const cleanup = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const endpoint = await launchBrowser(t, cleanup, undefined, ['--window-size=800,600']);
  const browser = await chromium.connectOverCDP(endpoint);
  cleanup.push(() => browser.close());
  const [page] = browser.contexts()[0].pages();
  const known = new PageText();
  known.remember('synthetic value', 'login', ['https://signin.example']);
  const width = () => page.evaluate(() => document.documentElement.clientWidth);
  const styles = () => page.evaluate(() => document.adoptedStyleSheets.length);
  // Also for a page with a content policy that allows no style.
  const policy = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">';
  const fresh = async html => {
    await page.goto('about:blank');
    await page.setContent(html);
    return width();
  };

  for (const [name, pageText] of [['nothing typed', new PageText()], ['a secret typed', known]])
    for (const html of [PAGE, policy + PAGE])
      for (const clip of [undefined, { x: 0, y: 1000, width: 5000, height: 500 }]) {
        const before = await fresh(html);
        assert.ok(before < 800, `the page has a scrollbar (${before})`);
        const file = await takeCovered(pageText, page, type => page.screenshot({ type, fullPage: true, clip }), true, clip);
        const image = await readPng(file);
        assert.deepEqual([image.width, image.height], [800, clip ? 500 : 3000], name);
        assert.deepEqual([...image.data.subarray(1 + 795 * image.size).subarray(0, 3)], [0, 0, 255], `${name}: the right edge`);
        assert.equal(await width(), before, `${name}: the scrollbar`);
        assert.equal(await styles(), 0);
      }

  // Nothing typed: what goes wrong is as before, and the style is gone.
  const nothing = new PageText();
  await fresh(PAGE);
  await assert.rejects(takeCovered(nothing, page, async () => { throw new Error('no picture'); }, true), { message: 'no picture' });
  assert.equal(await styles(), 0);
  await page.evaluate(() => { setTimeout(() => { const end = Date.now() + 1500; while (Date.now() < end); }, 20); });
  await new Promise(resolve => setTimeout(resolve, 200));
  let taken = 0;
  const take = () => { taken++; return page.screenshot({ fullPage: true }); };
  await assert.rejects(takeCovered(nothing, page, take, true, undefined, 400), { name: 'TimeoutError' });
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(taken, 0, 'no picture that nobody waits for, it would hold up the next one');
  assert.equal(await styles(), 0);
});
