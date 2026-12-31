const assert = require('node:assert/strict')
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core')
const origin = process.env.UI || 'http://127.0.0.1:5979'

async function check(browser, touch, theme) {
  const width = touch ? 390 : 1440
  const page = await browser.newPage({ viewport: { width, height: touch ? 844 : 900 }, hasTouch: touch, isMobile: touch })
  page.on('pageerror', console.error)
  // Mount the shipped component with two questions so the first shortcut has a visible effect.
  await page.route(origin + '/focus-proof', route => route.fulfill({ contentType: 'text/html',
    body: '<meta name="viewport" content="width=device-width"><main id="app" style="padding:16px"></main>' }))
  await page.goto(origin + '/focus-proof')
  await page.evaluate(async theme => {
    document.documentElement.dataset.theme = theme
    await import('/src/theme.css')
    await import('/src/style.css')
    const { default: Inbox } = await import('/src/components/NeedsYouInbox.vue')
    const { createApp } = await import(performance.getEntriesByType('resource').find(r => r.name.includes('/deps/vue.js')).name)
    const decisions = ['Visitor guide', 'Weekly report'].map((sessionTitle, id) => ({
      id, sessionId: String(id), sessionTitle, question: 'Include the summary?', options: ['Yes', 'No'],
      canAnswer: true, createdAt: new Date().toISOString()
    }))
    createApp(Inbox, { needsYou: { decisions } }).mount('#app')
    await document.fonts.ready
  }, theme)
  const list = page.locator('[data-needs-you]')
  const state = () => list.evaluate(el => [
    document.activeElement === el, getComputedStyle(el.querySelector('.selected')).outlineStyle === 'solid',
    !!el.querySelector('.selected kbd').getClientRects().length && getComputedStyle(el.querySelector('.selected kbd')).visibility === 'visible'
  ])
  const initial = await state()
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '-' + width + '-' + theme + '.png' })
  console.log(width, theme, initial)
  if (touch) {
    for (const key of ['PageDown', ' ', 'F5']) {
      const handled = await page.evaluate(key =>
        !document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })), key)
      assert.equal(handled, false)
      assert.deepEqual(await state(), initial)
    }
  }
  await page.keyboard.press('j')
  assert.deepEqual(await state(), [true, true, !touch])
  if (touch) {
    assert.equal(await list.locator('.selected').getAttribute('data-inbox-item'), 'decision:0')
    await page.keyboard.press('j')
  }
  assert.equal(await list.locator('.selected').getAttribute('data-inbox-item'), 'decision:1')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+Tab')
  assert.deepEqual(await state(), [true, true, !touch])
  await page.close()
  assert.deepEqual(initial, touch ? [false, false, false] : [true, true, true])
}

;(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
  try {
    const failures = []
    for (const touch of [true, false]) for (const theme of ['light', 'dark']) {
      try { await check(browser, touch, theme) } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures)
  } finally { await browser.close() }
})()
