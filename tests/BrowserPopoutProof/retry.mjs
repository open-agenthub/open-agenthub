import assert from 'node:assert/strict';
import { chromium } from '../../browser-runtime/node_modules/playwright-core/index.mjs';

const viewer = await chromium.connectOverCDP(process.env.VIEWER_CDP);
const context = viewer.contexts()[0];
const page = await context.newPage();
const cdp = await context.newCDPSession(page);
try {
  for (const variant of ['before', 'after']) {
    await page.goto(new URL('/' + variant + '.html', process.env.VIEWER_UI).href);
    await page.locator('.browser-overlay').waitFor();
    if (variant === 'after') await page.getByText(/retry automatically/).waitFor();
    for (const width of [1440, 390]) {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: width === 390 });
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        await page.screenshot({ path: process.env.SHOTS + '/' + variant + '-' + width + '-' + theme + '.png' });
      }
      const buttons = await page.locator('button:visible').evaluateAll(nodes => nodes.map(node => {
        const { width, height, bottom, right } = node.getBoundingClientRect();
        return [width, height, bottom <= innerHeight && right <= innerWidth];
      }));
      console.log(variant, width, buttons);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
  }
} finally {
  await page.close();
  await viewer.close();
}
