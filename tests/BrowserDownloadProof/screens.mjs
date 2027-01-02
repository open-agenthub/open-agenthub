import { chromium } from '../../browser-runtime/node_modules/playwright-core/index.mjs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const [stage, out] = process.argv.slice(2)
await mkdir(out, { recursive: true })
const browser = await chromium.launch({ executablePath: process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, headless: false })
try {
  const panelFilter = ['return', 'navigation', 'errors', 'upload', 'routine'].find(name => process.argv.includes('--' + name))
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 }, hasTouch: width === 390 })
    page.setDefaultTimeout(10000)
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    for (const theme of ['light', 'dark']) {
      for (const panel of panelFilter ? [panelFilter] : ['viewer', 'grant', 'request', ...(stage === 'after' ? ['errors'] : [])]) {
        await page.goto('http://127.0.0.1:5173/?theme=' + theme + '&' + panel)
        if (panel === 'routine') {
          const field = page.locator('[data-routine-browser-switch]')
          await field.waitFor()
          await page.evaluate(() => document.fonts.ready)
          await field.evaluate(el => el.scrollIntoView({block:'center'}))
          await field.focus()
          if (stage === 'after') {
            await page.keyboard.press('Tab')
            const sites = page.locator('[data-routine-upload-sites]')
            assert.ok(await sites.evaluate(el => el === document.activeElement))
            assert.equal(await sites.inputValue(), 'https://example.com')
          }
          const save = await page.locator('[data-submit]').boundingBox()
          assert.ok(save.y >= 0 && save.y + save.height <= inner(page))
          assert.ok(save.height >= (width === 390 ? 44 : 24))
          assert.ok(await field.evaluate(el => el.closest('label').getBoundingClientRect().height >= (innerWidth <= 390 ? 44 : 24)))
          await page.screenshot({path:join(out, '1060-' + stage + '-' + width + '-' + theme + '.png')})
          if (stage === 'after') {
            await page.locator('[data-routine-upload-sites]').fill('https://example.com\nhttps://portal.example.com')
            await page.locator('[data-submit]').click()
            const conflict = page.locator('[data-sites-conflict]')
            await conflict.waitFor()
            assert.ok(await conflict.evaluate(el => el === document.activeElement))
            for (const action of ['take','keep']) {
              const box = await page.locator('[data-sites-' + action + ']').boundingBox()
              assert.ok(box.height >= (width === 390 ? 44 : 24) && box.y + box.height <= save.y)
            }
            await page.screenshot({path:join(out, '1060-conflict-' + width + '-' + theme + '.png')})
            await page.locator('[data-sites-keep]').click()
            assert.ok(await page.locator('[data-submit]').isEnabled())
          }
          continue
        }
        await page.locator(panel === 'grant' ? '[data-browser-sites]' : panel === 'request' ? '[data-secret-request-site]' : '[data-browser-canvas] a').waitFor()
        await page.evaluate(() => document.fonts.ready)
        if (stage === 'after' && panel === 'viewer') {
          const button = page.locator('[data-save-download]')
          const markFits = () => page.locator('.browser-mark').evaluate(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth)
          await button.waitFor()
          assert.ok(await markFits(), 'the browser ownership label fits')
          await page.locator('[data-download]').waitFor()
          const controls = await page.locator('.browser-strip button:visible, [data-download] button').evaluateAll(elements =>
            elements.map(el => { const { width, height, bottom } = el.getBoundingClientRect(); return [el.textContent,width,height,bottom] }))
          console.log(width, theme, controls)
          const min = width === 390 ? 44 : 24
          assert.ok(controls.every(([,w,h,b]) => w >= min && h >= min && b <= inner(page)))
          for (let i = 0; i < 4 && !await button.evaluate(el => el.matches(':focus-visible')); i++)
            await page.keyboard.press('Tab')
          assert.equal(await button.evaluate(el => el.matches(':focus-visible')), true)
          await page.keyboard.press('Enter')
          await page.getByRole('button', { name: 'Saving next download · Cancel' }).waitFor()
          assert.ok(await markFits(), 'the label fits when armed')
          await page.screenshot({path:join(out, ['954',stage,'armed',width,theme].join('-') + '.png')})
          await page.keyboard.press('Space')
          await page.getByRole('button', { name: 'Save next download' }).waitFor()
        }
        if (panel === 'return') {
          // Pop out is offered on wide windows. The return bar survives resizing.
          if (width === 390) await page.setViewportSize({ width: 1440, height: 900 })
          await page.locator('.pop-out').click()
          if (width === 390) await page.setViewportSize({ width, height: 844 })
          const button = page.locator('.browser-return [data-save-download]')
          await button.focus()
          await page.keyboard.press('Enter')
          if (stage === 'after') await page.locator('.browser-return').getByText('Another download is in progress.').waitFor()
          const { height, width: target, y } = await button.boundingBox()
          const min = width === 390 ? 44 : 24
          assert.ok(height >= min && target >= min && y + height <= inner(page))
        }
        if (panel === 'upload' && stage === 'after') {
          const card = page.locator('[data-upload-card]')
          await card.waitFor()
          const buttons = card.getByRole('button')
          for (const button of await buttons.all()) {
            const box = await button.boundingBox()
            const min = width === 390 ? 44 : 24
            assert.ok(box.width >= min && box.height >= min && box.y >= 0 && box.y + box.height <= inner(page))
          }
          assert.deepEqual(await buttons.allTextContents(), ['Only this time', 'Allow until restart', 'Decline'])
          await buttons.first().focus()
          await page.keyboard.press('Tab')
          assert.ok(await buttons.nth(1).evaluate(el => el.matches(':focus-visible')))
          await page.keyboard.press('Tab')
          assert.ok(await buttons.last().evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'))
        }
        if (panel === 'navigation') await page.getByText('No download started', { exact: false }).waitFor()
        if (panel === 'errors') await page.locator('.downloads summary').click()
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        await page.screenshot({path:join(out, ['954',stage,panel,width,theme].join('-') + '.png')})
        if (panel === 'upload' && stage === 'after') {
          await page.getByRole('button', { name: 'Allow until restart' }).click()
          const sites = page.locator('[data-upload-sites]')
          await sites.locator('summary').click()
          await page.locator('[data-upload]').waitFor()
          const remove = sites.getByRole('button')
          const box = await remove.boundingBox()
          const min = width === 390 ? 44 : 24
          assert.ok(box.width >= min && box.height >= min && box.y + box.height <= inner(page))
          await page.screenshot({path:join(out, ['954',stage,'sites',width,theme].join('-') + '.png')})
          await remove.click()
          await sites.waitFor({state:'detached'})
          await page.reload()
          await page.getByRole('button', {name:'Only this time'}).focus()
          await page.keyboard.press('Enter')
          await page.locator('[data-upload-card]').waitFor({state:'detached'})
          assert.equal(await sites.count(), 0)
        }
      }
    }
    assert.deepEqual(errors, [])
    await page.close()
  }
} finally { await browser.close() }
function inner(page) { return page.viewportSize().height }
