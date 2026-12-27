// The session view on a phone (#783): the name keeps its row and the bar stays one line with every
// view, the warning and ⋯ in it. The rig has no browser and no expired secret, so those two are
// written into the session list's answer. The session itself is a real one.
// Run: UI=https://<host> ID=<session id> OUT=<dir> PLAYWRIGHT_FROM=<file next to node_modules> node phone.mjs
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, ID, OUT } = process.env
mkdirSync(OUT, { recursive: true })
const full = { browser: { phase: 'Running' }, repoUrl: 'https://example.com/shop/web.git', repos: [{ url: 'https://example.com/shop/web.git' }], secretsPendingRestart: true }
const browser = await chromium.launch()
try {
  await Promise.all([[390, 'light'], [390, 'dark'], [360, 'light'], [320, 'light']].map(async ([width, theme]) => {
    const context = await browser.newContext({ viewport: { width, height: 844 }, ignoreHTTPSErrors: true, isMobile: true, hasTouch: true, colorScheme: theme, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    await page.route('**/api/sessions', async route => {
      if (route.request().method() !== 'GET') return route.continue()
      const answer = await route.fetch()
      await route.fulfill({ response: answer, json: (await answer.json()).map(s => s.id === ID ? { ...s, ...full } : s) })
    })
    await page.goto(UI)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByRole('link', { name: 'Sign in as alice' }).click()
    await page.waitForSelector('.shell')
    await page.goto(`${UI}/s/${ID}`)
    await page.waitForSelector('[data-session-bar] [data-view="browser"]')
    const found = await page.evaluate(() => {
      const shown = e => e.getClientRects().length > 0, box = e => e.getBoundingClientRect()
      const bar = document.querySelector('[data-session-bar]')
      const buttons = [...bar.querySelectorAll('.tabs button, .menu-btn')].filter(shown)
      const head = document.querySelector('[data-phone-head] button')
      return { views: bar.querySelectorAll('[data-view]').length, buttons: buttons.length, rows: new Set(buttons.map(b => Math.round(box(b).top + box(b).height / 2))).size,
        narrow: buttons.filter(b => box(b).width < 44).length, name: Math.round(box(head.querySelector('.title')).width), target: Math.round(box(head).height),
        out: buttons.filter(b => box(b).right > innerWidth || box(b).left < 0).length, sideways: document.scrollingElement.scrollWidth - innerWidth }
    })
    await page.screenshot({ path: `${OUT}/phone-${width}-${theme}.png` })
    console.log(width, theme, JSON.stringify(found))
    assert.deepEqual([found.views, found.buttons, found.rows, found.narrow, found.out, found.sideways], [5, 7, 1, 0, 0, 0])
    assert.ok(found.name >= width * 0.6 && found.target >= 44, 'the name has most of its row')
    await page.locator('[data-phone-head] button').click()
    await page.waitForSelector('#app-sidebar[role="dialog"]')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => document.activeElement?.closest('[data-phone-head]'))
  }))
  console.log('one row with everything in it; the name opens the navigation and gets the focus back')
} finally { await browser.close() }
