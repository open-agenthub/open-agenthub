// Opens every pane of a session from the bottom bar (#783): one row, nothing past the edge, touch
// widths, and the terminal's WebSocket must stay open throughout.
// Run: UI=https://<host> ID=<session with a live agent> OUT=<dir> PLAYWRIGHT_FROM=<file next to node_modules> node panes.mjs
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, ID, OUT } = process.env
mkdirSync(OUT, { recursive: true })
const browser = await chromium.launch()
await Promise.all([[1440, 'light'], [1440, 'dark'], [1024, 'light'], [390, 'light'], [390, 'dark']].map(async ([width, theme]) => {
  const phone = width === 390
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage(), problems = []
  page.on('pageerror', error => problems.push(String(error)))
  let closed = 0
  page.on('websocket', socket => { if (socket.url().includes('/terminal')) socket.on('close', () => closed++) })
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('.shell')
  await page.goto(`${UI}/s/${ID}`)
  await page.waitForSelector('[data-workspace-composer] textarea:not([disabled])')
  await page.waitForTimeout(800)
  closed = 0
  const names = await page.locator('nav.tabs button').evaluateAll(all => all.map(el => el.dataset.view))
  for (const name of [...names, 'chat']) {
    // The open pane's button would close it (#826).
    if (await page.locator(`nav.tabs [data-view="${name}"]`).getAttribute('aria-pressed') !== 'true') await page.click(`nav.tabs [data-view="${name}"]`)
    await page.waitForTimeout(500)
    await page.screenshot({ path: `${OUT}/${name}-${width}-${theme}.png` })
    const found = await page.evaluate(min => {
      const bar = document.querySelector('[data-session-bar]')
      const buttons = [...bar.querySelectorAll('button')].filter(el => el.getClientRects().length && !el.closest('[data-session-menu-panel]'))
      const middles = buttons.map(el => { const r = el.getBoundingClientRect(); return (r.top + r.bottom) / 2 })
      return [document.scrollingElement.scrollWidth > innerWidth && 'page scrolls sideways', bar.scrollWidth > bar.clientWidth + 1 && 'bar overflows',
        Math.max(...middles) - Math.min(...middles) > 8 && 'bar has two rows', ...buttons.filter(el => el.getBoundingClientRect().width < min).map(el => `narrow: ${el.ariaLabel || el.textContent.trim()}`)].filter(Boolean)
    }, phone ? 44 : 24)
    problems.push(...found.map(text => `${name}: ${text}`))
  }
  if (closed) problems.push(`terminal connection closed ${closed} time(s)`)
  if (problems.length) process.exitCode = 1
  console.log(width, theme, names.join(' '), problems.length ? problems.join(' | ') : 'ok')
  await context.close()
}))
await browser.close()
