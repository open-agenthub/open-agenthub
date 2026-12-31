const assert = require('node:assert/strict')
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core')
const origin = process.env.UI || 'http://127.0.0.1:5988'
async function check(browser, width, theme) {
  const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 }, hasTouch: width === 390 })
  page.on('pageerror', console.error)
  page.setDefaultTimeout(20000)
  await page.context().route('**/api/**', route => route.fulfill({ json: [] }))
  await page.context().route(origin + '/settings/session-defaults', route => route.fulfill({
    contentType: 'text/html', body: '<main id="settings"></main>' }))
  await page.goto(origin + '/src/theme.css')
  await page.setContent('<main class="content"><section class="page" id="app"></section></main>')
  await page.evaluate(async theme => {
    document.documentElement.dataset.theme = theme
    await import('/src/fonts.js')
    await import('/src/theme.css')
    await import('/src/style.css')
    const { default: NewTask } = await import('/src/components/NewSessionDialog.vue')
    const { api } = await import('/src/api.js')
    const { createApp, h, ref } = await import(performance.getEntriesByType('resource').find(r => r.name.includes('/deps/vue.js')).name)
    const answers = { sessionDefaults: { autoApprove: false }, getCredentialStatus: {}, listProviderAccounts: {},
      getAllowedAgents: { agents: ['Claude'] }, mcpServers: [], listSecrets: [] }
    for (const [name, value] of Object.entries(answers)) api[name] = async () => value
    api.trailer = async () => ({ enterprise: true, instance: !!localStorage.getItem('trailer') })
    createApp({ render: () => h(NewTask, { embedded: true }) }).provide('isAdmin', ref(true)).mount('#app')
    await document.fonts.ready
  }, theme)
  const draft = page.locator('textarea[data-new-task]')
  await draft.fill('Check the links on example.com')
  const advanced = page.locator('[data-advanced]')
  if (await advanced.getAttribute('aria-expanded') === 'false') await advanced.click()
  const check = page.locator('.trailer input')
  assert.ok(await check.isDisabled())
  await check.evaluate(el => el.scrollIntoView({ block: 'center' }))
  await page.waitForTimeout(300)
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '-' + width + '-' + theme + '.png' })
  if (!process.env.BEFORE) {
    const link = page.locator('.trailer-settings')
    await link.focus()
    const size = await link.boundingBox()
    assert.ok(size.height >= (width === 390 ? 44 : 24))
    const [settings] = await Promise.all([page.waitForEvent('popup'), link.press('Enter')])
    await settings.waitForURL(origin + '/settings/session-defaults')
    await settings.evaluate(async () => {
      const { default: Pane } = await import('/src/components/SessionDefaultsPane.vue')
      const { api } = await import('/src/api.js')
      api.sessionDefaults = async () => ({ autoApprove: false })
      api.trailer = async () => ({ enterprise: true, instance: false })
      api.setTrailer = async value => {
        localStorage.setItem('trailer', String(value))
        return { enterprise: true, instance: value }
      }
      const { createApp } = await import(performance.getEntriesByType('resource').find(r => r.name.includes('/deps/vue.js')).name)
      createApp(Pane).mount('#settings')
    })
    await settings.locator('.trailer input').check()
    await settings.close()
    await page.bringToFront()
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByText('On for this instance.', { exact: false }).first().waitFor()
    assert.ok(await check.isChecked() && await check.isDisabled())
    assert.equal(await draft.inputValue(), 'Check the links on example.com')
    console.log(width, theme, size)
  }
  await page.close()
}
;(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
  try { for (const width of [390, 1440]) for (const theme of ['light', 'dark']) await check(browser, width, theme) }
  finally { await browser.close() }
})()
