import chromium from '@sparticuz/chromium'
import { chromium as engine } from 'playwright-core'
import assert from 'node:assert/strict'
const browser = await engine.launch({ executablePath: await chromium.executablePath(), args: chromium.args })
try {
  const page = await browser.newPage()
  page.on('pageerror', console.error)
  for (const width of [1440,390]) for (const theme of ['light','dark'])
    for (const view of ['home','usage']) for (const phase of [process.argv[2] || 'after']) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
      await page.goto('http://127.0.0.1:5173/proof.html?' + view + '&theme=' + theme + '&' + phase)
      const title = page.locator(view === 'home' ? '.spend-title' : '.ttitle').first()
      await title.waitFor({ state: 'attached', timeout: 30000 })
      assert.equal(await title.evaluate(e => e.firstChild.textContent.trim()), phase === 'before' ? 's' : 'Deleted session · Nightly report')
      await page.evaluate(() => document.fonts.ready)
      assert.ok((await title.boundingBox()).height > 0)
      console.log(view, phase, width, theme, await page.evaluate(() => [document.documentElement.scrollWidth,
        ...[...document.querySelectorAll('button,a')].filter(e => e.offsetWidth).map(e => [e.offsetWidth,e.offsetHeight])]))
      await page.screenshot({path: [view,phase,width,theme].join('-')+'.png', fullPage:true})
    }
} finally { await browser.close() }
