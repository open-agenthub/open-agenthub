const { chromium } = require(process.env.PLAYWRIGHT || '/opt/session-agent/node_modules/playwright-core')
const assert = require('node:assert/strict')
const { CDP, UI_HOST, SESSION, OUT, SIDE } = process.env
const origin = 'https://' + UI_HOST + ':5173'

async function run() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0].pages()[0]
  await page.bringToFront()
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Security.setIgnoreCertificateErrors', { ignore: true })
  page.setDefaultTimeout(8000)
  for (const width of [1440, 390]) for (const theme of ['light', 'dark']) {
    const mobile = width === 390
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: mobile ? 844 : 900, deviceScaleFactor: 1, mobile })
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: mobile })
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
    await page.goto(origin + '/s/' + SESSION)
    const indicator = page.getByRole('button', { name: '3 session problems' })
    await (SIDE === 'before' ? page.locator('[data-handover-failed]') : indicator).waitFor()
    await page.evaluate(() => document.fonts.ready)
    async function shot(view) {
      const name = [SIDE, width, theme, view].join('-')
      const result = await page.evaluate(min => {
        const height = selector => Math.round(document.querySelector(selector).getBoundingClientRect().height)
        const small = [...document.querySelectorAll('[data-session-bar] button, dialog button, .workspace-composer button')]
          .filter(b => b.offsetWidth && (b.offsetWidth < min || b.offsetHeight < min)).map(b => b.outerHTML.slice(0, 100))
        return { bar: height('[data-session-bar]'), conversation: height('.conversation'), small,
          overflow: document.documentElement.scrollWidth > innerWidth }
      }, mobile ? 44 : 24)
      console.log(name, JSON.stringify(result))
      await page.screenshot({ path: OUT + '/' + name + '.png' })
    }
    await shot('workspace')
    if (SIDE === 'before') continue
    await indicator.focus()
    await page.keyboard.press('Enter')
    await page.getByText('State not saved', { exact: true }).waitFor()
    await shot('problems')
    await page.keyboard.press('Escape')
    assert(await indicator.evaluate(el => el === document.activeElement))
    if (mobile) await page.getByRole('button', { name: /Session actions/ }).click()
    await page.locator(mobile ? '[data-menu-pause]' : '[data-session-bar] [aria-label="Pause"]').click()
    const dialog = page.getByRole('dialog', { name: 'Recent progress may not be saved' })
    await dialog.waitFor()
    await shot('pause')
    for (const key of ['Shift+Tab', 'Tab', 'Tab']) {
      await page.keyboard.press(key)
      assert(await dialog.evaluate(el => el.contains(document.activeElement)))
    }
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  }
}
run().then(() => process.exit(0), e => { console.error(e); process.exit(1) })
