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
      uiMode: 'terminal', agent: 'Claude', canWrite: true, canManage: true }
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
    await page.locator('[data-session-menu-toggle]:visible').last().press('Enter')
    await page.locator('[data-send-message-toggle]:visible').last().press('Enter')
    await page.locator('[data-send-message-priority]').uncheck()
    await page.locator('[data-send-message-text]').fill('Please review the changes.')
    if (!before) {
      for (const control of await page.locator('.send-flags label, [data-send-message-close], [data-send-message-submit]').all()) {
        const box = await control.boundingBox()
        assert.ok(Math.min(box.width, box.height) >= (phone ? 44 : 24), JSON.stringify(box))
        assert.ok(box.y + box.height <= page.viewportSize().height)
      }
      for (const field of ['priority', 'interrupt', 'submit']) {
        await page.keyboard.press('Tab')
        assert.ok(await page.locator('[data-send-message-' + field + ']:focus-visible').count())
      }
    }
    await page.locator('[data-send-message-submit]').press('Enter')
    const note = await page.locator('[data-send-message-note]').innerText()
    assert.match(note, before ? /Delivered/ : /Queued/)
    await page.evaluate(() => document.fonts.ready)
    await shot(before ? 'before' : 'after')
    await page.close()
  }
} finally {
  await browser.close()
}
