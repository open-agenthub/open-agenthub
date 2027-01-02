import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright-core')
const browser = await chromium.launch()
const before = process.argv.includes('--before')
try {
  for (const width of [390, 1440]) for (const theme of ['light', 'dark']) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 },
      hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    await page.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
    const shot = name => page.screenshot({ path: process.env.OUT + '/' + [name, width, theme].join('-') + '.png' })
    const session = { id: 'proof', title: 'Run reports', phase: 'Running', mode: 'Interactive',
      signalNotice: 'failed-question', questionPending: true, uiMode: 'terminal', agent: 'Claude', canWrite: true, canManage: true }
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/messages') && route.request().method() === 'POST')
        return route.fulfill({ json: { id: 'm', deliveredVia: 'mod' } })
      return route.fulfill({ json: {
        '/api/config': { authority: '' }, '/api/sessions': [session], '/api/sessions/proof': session,
        '/api/sessions/proof/conversation': { entries: [], source: 'native', length: 0 },
        '/api/credentials': {}, '/api/agents/allowed': { agents: ['Claude'] }
      }[path] || [] })
    })
    const activity = state => JSON.stringify({ type: 'agenthub', subtype: 'activity', state, source: 'hooks' })
    await page.routeWebSocket('**/ws/**', ws => {
      ws.onMessage(() => ws.send(activity('working')))
    })
    await page.goto((process.env.ORIGIN || 'http://127.0.0.1:5173') + '/s/proof')
    const menu = page.locator('[data-session-menu-toggle]:visible').last()
    await menu.waitFor()
    if (!before) {
      const notice = page.locator('[data-signal-notice]')
      await notice.filter({ hasText: 'Signal couldn’t deliver this question to you. Answer here.' }).waitFor()
      const box = await notice.boundingBox()
      assert.ok(box.y >= 0 && box.y + box.height <= page.viewportSize().height)
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await menu.focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Escape')
    await menu.waitFor()
    await page.evaluate(() => document.fonts.ready)
    await shot(before ? 'before' : 'after')
    await page.close()
  }
} finally {
  await browser.close()
}
