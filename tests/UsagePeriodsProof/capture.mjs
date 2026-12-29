import chromium from '@sparticuz/chromium'
import { chromium as engine } from 'playwright-core'
import assert from 'node:assert/strict'
const browser = await engine.launch({ executablePath: await chromium.executablePath(), args: chromium.args })
try {
  const page = await browser.newPage({ timezoneId:'Europe/Berlin' })
  page.on('pageerror', console.error)
  const phase = process.argv[2] || 'after'
  for (const width of [1440,1024,390]) for (const theme of ['light','dark'])
    {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
      await page.goto('http://127.0.0.1:5173/proof.html?usage&theme=' + theme)
      const title = page.locator('.ttitle').first()
      await title.waitFor({ state: 'attached', timeout: 30000 })
      assert.equal(await title.evaluate(e => e.firstChild.textContent.trim()), phase === 'before' ? 'Deleted session · Nightly report' : 'Deleted session · Report')
      await page.evaluate(() => document.fonts.ready)
      assert.ok((await title.boundingBox()).height > 0)
      console.log( phase, width, theme, await page.evaluate(() => [document.documentElement.scrollWidth,
        ...[...document.querySelectorAll('button,a')].filter(e => e.offsetWidth).map(e => [e.offsetWidth,e.offsetHeight])]))
      await page.screenshot({path: ['usage',phase,width,theme].join('-')+'.png', fullPage:true})
      if (phase === 'before') continue
      for (const key of ["apiCostUsd","apiTokens","subscriptionTokens"]) {
        assert.ok(await page.locator(".column ." + key).last().evaluate(el => {
          const css = getComputedStyle(el)
          return el.offsetHeight > 0 && (css.backgroundColor !== "rgba(0, 0, 0, 0)" || css.backgroundImage !== "none")
        }))
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      const minimum = width === 390 ? 44 : 24
      for (const control of await page.locator('select,input,button').all()) {
        const rect = await control.boundingBox()
        assert.ok(rect.height >= minimum && rect.width >= minimum, JSON.stringify(rect))
      }
      const range = page.locator('.filters select').first()
      const unit = page.locator('.filters select').last()
      await page.getByText('Times in Europe/Berlin', {exact:false}).waitFor()
      assert.deepEqual(await page.evaluate(() => window.periodQuery), {zone:'Europe/Berlin',start:'2026-02-01',end:'2026-04-01'})
      await range.selectOption('last')
      await page.locator('[data-api-cost]').getByText('$2.00').waitFor()
      await range.selectOption('1')
      await page.locator('[data-api-cost]').getByText('$3.00').waitFor()
      await range.selectOption('3')
      await range.focus()
      await page.keyboard.press('Tab')
      assert.ok(await unit.evaluate(el => el === document.activeElement && el.matches(':focus-visible')))
      await unit.selectOption('week')
      await page.getByText('Usage by week').waitFor()
      await page.getByRole('button', {name:'Show as table'}).click()
      await page.getByText('Week starting Monday').waitFor()
      await unit.selectOption('day')
      await page.getByText('Usage by day').waitFor()
      await page.getByRole('slider').press('Home')
      assert.equal(await page.getByRole('slider').inputValue(), '0')
      await page.getByLabel('Rank by').selectOption('model')
      await page.getByText('large', {exact:true}).waitFor()
      await range.selectOption('custom')
      assert.equal(await page.locator('input[type=date]').count(), 2)
      await range.selectOption('all')
      await page.getByText('Deleted session · Nightly report').first().waitFor()
    }
} finally { await browser.close() }
