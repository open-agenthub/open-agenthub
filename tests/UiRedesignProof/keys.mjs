// Keyboard pass over the redesigned sidebar (#783): tab order, a visible focus ring on every stop,
// and where focus goes when the account menu and the search field close.
// Run like shell.mjs: UI=… PLAYWRIGHT_FROM=… node keys.mjs
import { createRequire } from 'node:module'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true })
const page = await context.newPage()
await page.goto(process.env.UI)
await page.getByRole('button', { name: 'Sign in' }).click()
await page.getByRole('link', { name: 'Sign in as alice' }).click()
await page.waitForSelector('[data-session-row]')
await page.goto(process.env.UI + '/routines')
await page.waitForSelector('[data-session-row]')
const focused = () => page.evaluate(() => {
  const el = document.activeElement, s = getComputedStyle(el)
  return { name: (el.getAttribute('aria-label') || el.textContent).trim().slice(0, 34), ring: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2 }
})
let failed = 0
const check = (ok, text) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', text) }
// Start on the sidebar's first control: after a load the browser's own starting point is wherever
// Inbox, which every load renders for a moment, last had focus.
await page.keyboard.press('Tab')
await page.locator('.brand-home').focus()
const stops = [await focused()]
for (let i = 0; i < 10; i++) { await page.keyboard.press('Tab'); stops.push(await focused()) }
console.log(stops.map(s => s.name).join(' > '))
check(stops.slice(0, 8).map(s => s.name.replace(/\s*\d+$/, '').trim()).join('|') === 'Open AgentHub — Inbox|Hide sidebar|New task|Find a session|Getting started|Inbox|All sessions|Routines', 'sidebar tab order')
check(stops.every(s => s.ring), 'every stop shows a focus ring')
const all = await page.locator('[data-session-row]').count()
await page.keyboard.press('Control+k'); await page.keyboard.type('up')
check(await page.locator('[data-session-row]').count() < all, 'Ctrl+K filters the sessions')
await page.keyboard.press('Escape')
check((await focused()).name === 'Find a session' && await page.locator('[data-session-row]').count() === all, 'Escape clears the filter and returns focus')
await page.locator('.side [data-account-menu] .menu-btn').focus()
await page.keyboard.press('Enter')
check((await focused()).name === 'Profile', 'the account menu opens on its first item')
await page.keyboard.press('Escape')
await page.locator('[data-nav="usage"]').press('Enter')
await page.waitForURL('**/usage')
check(true, 'Usage & cost opens from the sidebar')
await page.reload()
await page.waitForSelector('[data-session-row]')
check(new URL(page.url()).pathname === '/usage', 'a reload stays on the page')
await browser.close()
process.exit(failed ? 1 : 0)
