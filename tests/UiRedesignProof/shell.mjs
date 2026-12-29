// Screenshots and layout checks of the redesigned shell (#783) on the real backend.
// Per view: sideways scroll, controls under the minimum target (44 px touch, 24 px mouse) in the
// shell, web fonts loaded, page errors. Views run in parallel, one context per theme and width.
// SIDE=before shoots the shared pages of main on the same rig, for the comparison.
// Run: UI=https://<pod-ip>:5173 OUT=<dir> SESSION=<id> node shell.mjs   (Playwright on NODE_PATH's side: run from its folder)
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, OUT, SESSION } = process.env
mkdirSync(OUT, { recursive: true })
const SIZES = { 1440: 900, 390: 844 }
const results = []

async function run(browser, theme, width) {
  const phone = width === 390
  const context = await browser.newContext({ viewport: { width, height: SIZES[width] }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(String(error)))
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('.shell')
  const skip = page.getByRole('button', { name: /skip guide/i })
  if (await skip.isVisible().catch(() => false)) await skip.click()
  await page.waitForSelector('[data-session-row]', { state: 'attached' })

  async function shot(name) {
    await page.waitForTimeout(250)
    const measured = await page.evaluate(min => {
      const small = // A session's title button is its keyboard stop; the pointer target is the whole row.
        [...document.querySelectorAll('.side button:not([data-session-pick]), .side a, .rail button, .settings-page .subnav :is(button, select), [data-phone-bar] button, [data-session-row], .sessions-page :is(button, select), .connections button')].filter(el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
        .map(el => { const r = el.getBoundingClientRect(); return { el: el.getAttribute('aria-label') || el.textContent.trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height) } })
        .filter(r => r.w && (r.w < min || r.h < min))
      return { sideways: document.scrollingElement.scrollWidth - innerWidth, small, fonts: [...document.fonts].filter(f => f.status === 'error').length, cut: [...document.querySelectorAll('.sessions-page [data-session-open]')].filter(el => el.scrollWidth > el.clientWidth + 1).length, family: [...document.fonts].some(f => f.family.includes('Funnel Sans') && f.status === 'loaded') }
    }, phone ? 44 : 24)
    await page.screenshot({ path: join(OUT, `${name}-${width}-${theme}.png`) })
    results.push({ view: name, width, theme, ...measured })
  }
  for (const [name, path] of [['inbox', '/'], ['sessions', '/sessions'], ['routines', '/routines'], ['connections', '/settings/connections'], ['usage', '/usage'], ['settings', '/settings/credentials'], ['session', `/s/${SESSION}`]]) {
    await page.goto(UI + path)
    await page.waitForSelector('[data-session-row]', { state: 'attached' })
    await shot(name)
    if (name === 'sessions') { await page.locator('[data-session-item] [data-row-menu] button').first().click(); await shot('sessions-menu') }
  }
  // main has none of the new shell controls: only the pages both versions share.
  if (process.env.SIDE === 'before') { await context.close(); return }
  await page.goto(UI)
  await page.waitForSelector('[data-session-row]', { state: 'attached' })
  if (phone) { await page.locator('[data-phone-bar] [data-navigation-toggle]').click(); await shot('drawer') }
  await page.locator('.side [data-account-menu] .menu-btn').click(); await shot('account')
  await page.keyboard.press('Escape')
  if (phone) { if (!(await page.locator('.side').isVisible())) await page.locator('[data-phone-bar] [data-navigation-toggle]').click() }
  await page.locator('[data-search-toggle]').click(); await page.keyboard.type('up'); await shot('search')
  await page.keyboard.press('Escape')
  if (!phone) { await page.locator('[data-sidebar-collapse]').click(); await shot('rail') }
  results.push({ view: 'errors', width, theme, errors })
  await context.close()
}

const browser = await chromium.launch()
await Promise.all(['light', 'dark'].flatMap(theme => [1440, 390].map(width => run(browser, theme, width))))
await browser.close()
writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 1))
let failed = 0
for (const r of results) {
  const problems = r.view === 'errors' ? r.errors : [r.sideways > 0 && `sideways ${r.sideways}`, r.small.length && `small ${JSON.stringify(r.small)}`, r.cut && `${r.cut} names cut off`, r.fonts && 'font errors', !r.family && 'font missing'].filter(Boolean)
  if (problems.length) { failed++; console.log(r.view, r.width, r.theme, problems.join(' | ').slice(0, 500)) }
}
console.log(`${results.length} checks, ${failed} with findings`)
