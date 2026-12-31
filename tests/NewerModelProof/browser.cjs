'use strict'
// The hint in the real composer and picker, with the list the pinned Codex ships. See README.md.
const assert = require('node:assert/strict')
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core')
const origin = process.env.UI || 'http://127.0.0.1:5864'
const models = require('../../frontend/src/lib/fixtures/cli-model-lists.json').codex.models

function luminance(rgb) {
  const [r, g, b] = rgb.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

async function check(browser, width, theme) {
  const phone = width < 700
  const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, isMobile: phone })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route(origin + '/hint-proof', route => route.fulfill({ contentType: 'text/html',
    body: '<meta name="viewport" content="width=device-width"><style>#app{position:fixed!important;inset:auto 0 0 0!important;height:auto!important;min-height:0!important;container:chat / inline-size}</style><main id="app"></main>' }))
  await page.goto(origin + '/hint-proof')
  await page.evaluate(async ({ theme, models }) => {
    document.documentElement.dataset.theme = theme
    await import('/src/theme.css')
    await import('/src/style.css')
    const { default: Chip } = await import('/src/components/workspace/SessionModelSwitch.vue')
    const { default: Composer } = await import('/src/components/workspace/WorkspaceComposer.vue')
    const { createApp, h, reactive } = await import(performance.getEntriesByType('resource').find(r => r.name.includes('/deps/vue.js')).name)
    // An unchecked list is the same page without the hint. The key makes the component read again.
    const state = window.fixture = reactive({ verified: false, mode: 'live', key: 0, switched: [] })
    const session = reactive({ id: 'demo', agent: 'Codex', authMode: 'Subscription', resolvedCredentialId: 'demo', reportedModel: 'gpt-6.1-sol' })
    const client = {
      sessionModels: async () => state.down ? Promise.reject(new Error('down')) : ({ switchMode: state.mode, canSwitch: true, selected: null,
        catalog: { state: 'ok', source: 'cli', verified: state.verified, models } }),
      switchSessionModel: async (id, model) => { state.switched.push(model); return { mode: state.mode, model } }
    }
    createApp({ render: () => h(Composer, { sessionId: session.id, enabled: true, loadCommands: async () => [] },
      { model: () => h(Chip, { client, session, placement: 'up', key: state.key }) }) }).mount('#app')
    await document.fonts.ready
  }, { theme, models })
  const button = page.locator('[data-model-switch-toggle]')
  const mark = button.locator('[data-model-newer-mark]')
  const shot = name => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}-${width}-${theme}-${name}.png` })
  const show = async (verified, mode = 'live') => {
    await page.evaluate(([v, m]) => { window.fixture.verified = v; window.fixture.mode = m; window.fixture.key++ }, [verified, mode])
    await button.waitFor()
    await page.waitForTimeout(50)
  }
  await button.waitFor()
  assert.equal(await mark.count(), 0)
  const before = await button.boundingBox()
  await shot('before')
  if (process.env.BASELINE) return page.close()

  await show(true)
  await mark.waitFor()
  const after = await button.boundingBox()
  assert.deepEqual(after, before, 'the mark must not move or widen the button')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
  await shot('hint')

  // Visible, not cut off by a parent, and distinct from what is behind it.
  const seen = await mark.evaluate(el => {
    const box = el.getBoundingClientRect()
    const at = [[1, 0.5], [0.5, 1], [0, 0.5], [0.5, 0]].map(([x, y]) => [box.left + 0.5 + x * (box.width - 1), box.top + 0.5 + y * (box.height - 1)])
    let parent = el.parentElement, cut = false
    for (; parent; parent = parent.parentElement) {
      const p = parent.getBoundingClientRect(), style = getComputedStyle(parent)
      if (style.overflowX !== 'visible' && at.some(([x, y]) => x < p.left || x > p.right || y < p.top || y > p.bottom)) cut = true
    }
    const canvas = document.createElement('canvas').getContext('2d')
    const rgb = color => { canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3) }
    let behind = el.parentElement
    while (/^(transparent|rgba\(0, 0, 0, 0\))$/.test(getComputedStyle(behind).backgroundColor)) behind = behind.parentElement
    return { cut, size: box.width, dot: rgb(getComputedStyle(el).backgroundColor), behind: rgb(getComputedStyle(behind).backgroundColor) }
  })
  assert.equal(seen.cut, false, 'the mark is cut off')
  const ratio = contrast(seen.dot, seen.behind)
  assert.ok(ratio >= 3, `contrast ${ratio}`)
  assert.match(await button.getAttribute('aria-label'), /newer: GPT-6\.2-Sol$/)

  // By keyboard: open, first Tab reaches the hint, Enter switches.
  await button.focus()
  await page.keyboard.press('Enter')
  const hint = page.locator('[data-model-newer]')
  await hint.waitFor()
  await shot('picker')
  const box = await hint.boundingBox()
  assert.ok(box.height >= 44 && box.y >= 0 && box.y + box.height <= page.viewportSize().height)
  await page.keyboard.press('Tab')
  assert.equal(await hint.evaluate(el => el === document.activeElement), true)
  await shot('focus')
  await page.keyboard.press('Enter')
  await hint.waitFor({ state: 'detached' })
  assert.deepEqual(await page.evaluate(() => [...window.fixture.switched]), ['gpt-6.2-sol'])
  assert.equal(await mark.count(), 0)
  await page.keyboard.press('Escape')

  await show(true, 'restart')
  await button.click()
  assert.match(await hint.innerText(), /from the next restart/)
  await shot('restart')
  await page.keyboard.press('Escape')

  // A failed request leaves the button and offers to read again.
  await page.evaluate(() => { window.fixture.down = true })
  await button.click()
  const retry = page.locator('[data-model-list-retry]')
  await retry.waitFor()
  assert.equal(await mark.count(), 0)
  assert.equal((await button.boundingBox()).height, after.height)
  const reach = await retry.boundingBox()
  assert.ok(reach.height >= (phone ? 44 : 24) && reach.x + reach.width <= width)
  await shot('failed')
  await page.evaluate(() => { window.fixture.down = false })
  await retry.click()
  await hint.waitFor()
  assert.deepEqual(errors, [])
  console.log(width, theme, 'button', Math.round(after.width), 'x', Math.round(after.height), 'mark', seen.size, 'contrast', ratio.toFixed(1), 'entry', Math.round(box.height))
  await page.close()
}

;(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
  try { for (const width of [320, 390, 1440]) for (const theme of ['light', 'dark']) await check(browser, width, theme) }
  finally { await browser.close() }
})().catch(error => { console.error(error); process.exitCode = 1 })
