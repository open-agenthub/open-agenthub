const assert = require('node:assert/strict')
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core')
const origin = process.env.UI || 'http://127.0.0.1:5864'

async function record(browser, width, theme) {
  const phone = width === 390
  const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, isMobile: phone })
  page.on('pageerror', console.error)
  await page.route(origin + '/model-proof', route => route.fulfill({ contentType: 'text/html',
    body: '<meta name="viewport" content="width=device-width"><main style="container:chat / inline-size" id="app"></main>' }))
  await page.goto(origin + '/model-proof')
  await page.evaluate(async theme => {
    document.documentElement.dataset.theme = theme
    await import('/src/theme.css')
    await import('/src/style.css')
    const { default: Chip } = await import('/src/components/workspace/SessionModelSwitch.vue')
    const { default: Composer } = await import('/src/components/workspace/WorkspaceComposer.vue')
    const { createApp, h, reactive } = await import(performance.getEntriesByType('resource').find(r => r.name.includes('/deps/vue.js')).name)
    const session = window.fixture = reactive({ id: 'demo', agent: 'Codex', reportedModel: 'demo-1' })
    const client = { sessionModels: async () => ({ switchMode: 'live', canSwitch: true, selected: null,
      catalog: { state: 'ok', models: [{ id: 'demo-1', label: 'Demo One' }] } }) }
    createApp({ render: () => h(Composer, { sessionId: session.id, enabled: true, loadCommands: async () => [] },
      { model: () => h(Chip, { client, session }) }) }).mount('#app')
    await document.fonts.ready
  }, theme)
  const button = page.locator('[data-model-switch-toggle]')
  await button.waitFor()
  async function snapshot(name) {
    if (process.env.SHOTS) await page.screenshot({path: process.env.SHOTS + '-' + width + '-' + theme + '-' + name + '.png'})
  }
  await snapshot('model')
  const box = await button.boundingBox()
  console.log(width, theme, box)
  if (!process.env.BASELINE) {
    assert.equal(await button.innerText(), 'Demo One')
    // Shared controls extend the hit area past the visible button.
    const hit = await button.evaluate(el => {
      const box = el.getBoundingClientRect()
      const x = box.left + box.width / 2
      const y = box.top + box.height / 2
      let height = 0
      for (let dy = -30; dy < 30; dy++) if (el.contains(document.elementFromPoint(x, y + dy))) height++
      return height
    })
    console.log('hit height', hit)
    assert.ok(hit >= (phone ? 44 : 24))
    await button.click()
    assert.match(await page.locator('[data-model-report]').textContent(), /CLI default/)
    await snapshot('picker')
    await page.keyboard.press('Escape')
    await page.evaluate(() => { window.fixture.reportedModel = 'demo-' + 'x'.repeat(190) })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    assert.equal((await button.boundingBox()).height, box.height)
    await snapshot('long')
    console.log('long id', await button.locator('.value').evaluate(el => [el.clientWidth, el.scrollWidth, getComputedStyle(el).textOverflow]))
  }
  await page.close()
}
;(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
  try { for (const width of [390, 1440]) for (const theme of ['light', 'dark']) await record(browser, width, theme) }
  finally { await browser.close() }
})()
