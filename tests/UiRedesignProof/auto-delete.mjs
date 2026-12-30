// When and in which words a session's auto-delete deadline shows (#913). The hub is a stand-in; nothing is reloaded.
// Run: UI=http://<frontend> OUT=<dir> PLAYWRIGHT_FROM=<file next to node_modules> node auto-delete.mjs
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, OUT } = process.env
mkdirSync(OUT, { recursive: true })
const HOUR = 3_600_000, DAY = 24 * HOUR, now = new Date().toISOString()
const failed = []
const browser = await chromium.launch()
async function walk(width, theme) {
  const phone = width === 390, tag = `${width}-${theme}`
  const check = (ok, words) => { console.log(ok ? 'ok  ' : 'FAIL', tag, words); if (!ok) failed.push(words) }
  const session = (id, title, after, left, from = 'lastActivity') => ({ id, title, phase: 'Running', mode: 'Interactive', agent: 'Claude', authMode: 'Subscription', uiMode: 'terminal', accessRole: 'Owner',
    createdAt: now, lastActivityAt: now, repos: [], projectId: 'p1', autoDeleteAfterSeconds: after / 1000, autoDeleteFrom: from, expiresAt: new Date(Date.now() + left).toISOString() })
  const sessions = [session('s1', 'Shop texts', 3 * DAY, 3 * DAY - 60_000), session('s2', 'Price check', 12 * HOUR, 12 * HOUR - 60_000, 'start'), session('s3', 'Yearly archive', 90 * DAY, 30 * DAY)]
  const data = { config: { authority: '', authMode: 'oidc', version: '', gitEnabled: false, browserEnabled: true }, sessions, 'sessions/shared': [], projects: [{ id: 'p1', name: 'Web shop', accessRole: 'Owner', secretIds: [], mcpServerIds: [] }],
    'needs-you': { decisions: [], approvals: [] }, 'admin/access': { isAdmin: false }, 'agents/allowed': { agents: ['Claude'] }, 'credentials/accounts': {}, credentials: { anthropicApiKey: true }, 'session-defaults': {}, 'me/onboarding': { version: 1, done: [], demoSessionIds: [] } }
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  let loads = 0; page.on('load', () => loads++)
  await page.route('**/api/**', route => {
    const what = new URL(route.request().url()).pathname.replace('/api/', ''), id = what.match(/^sessions\/(s\d)$/)?.[1]
    return route.fulfill({ json: id ? sessions.find(s => s.id === id) : data[what] ?? (/files$/.test(what) ? { files: [] } : []) })
  })
  await page.routeWebSocket(/\/ws\//, () => {})
  const lines = () => page.locator('[data-session-row] [data-expires-at]').allInnerTexts()
  const shot = name => page.screenshot({ path: `${OUT}/${name}-${tag}.png` })
  await page.goto(`${UI}/s/s1`); await page.waitForSelector('.shell')
  if (phone) await page.locator('[data-navigation-toggle]:visible, button[aria-label*="avigation"]:visible').first().click()
  await page.waitForSelector('[data-session-row]')
  check((await lines()).length === 0, 'far away: no line in the sidebar')
  check(/Deletes in 2 d 23 h \(3 days after the last activity\)/.test(await page.locator('[data-session-row="s1"] [data-session-pick]').getAttribute('title')), 'the tooltip names it')
  // The selected row is as wide as the others until its buttons show; on a phone they have their own line.
  const line = page.locator('[data-session-row="s1"] .meta').first(), acts = page.locator('[data-session-row="s1"] .acts')
  const whole = () => line.evaluate(e => e.scrollWidth <= e.clientWidth)
  if (!phone) await page.mouse.move(width - 20, 20)
  check(await whole() && await line.innerText() === 'Running · Interactive · Claude', 'the selected row names the agent')
  if (!phone) await page.locator('[data-session-row="s1"]').hover()
  await page.waitForTimeout(300)
  check(await acts.evaluate(e => getComputedStyle(e).opacity === '1' && getComputedStyle(e).position === 'static') && (!phone || await whole()), 'its buttons show and cover nothing')
  if (!phone) await page.mouse.move(width - 20, 20)
  await shot('far')
  Object.assign(sessions[0], { expiresAt: new Date(Date.now() + 5.5 * HOUR).toISOString() }); Object.assign(sessions[1], { expiresAt: new Date(Date.now() + 40.5 * 60_000).toISOString() })
  await page.waitForTimeout(6000)
  check((await lines()).join() === 'Deletes in 5 h,Deletes in 40 min', `near: ${(await lines()).join(', ')}`)
  check(await page.locator('[data-session-row] [data-expires-at]').evaluateAll(all => all.every(e => e.scrollWidth <= e.clientWidth && e.getBoundingClientRect().height < 24)), 'each on one line, not cut off')
  await shot('near')
  Object.assign(sessions[0], { expiresAt: new Date(Date.now() + 3 * DAY).toISOString() })
  await page.waitForTimeout(6000)
  check((await lines()).join() === 'Deletes in 40 min', 'used again: the line is gone')
  check(loads === 1, 'without a reload')
  if (phone) { await page.keyboard.press('Escape'); await page.waitForTimeout(300) }
  await page.locator('button[aria-label^="Session actions"]:visible').click()
  check(/Deletes in \d d( \d+ h)? \(3 days after the last activity\)/.test(await page.locator('.menu-meta[data-expires-at]').innerText()), 'the menu of the session names it')
  await shot('menu')
  await page.locator('[data-edit-session]').click()
  const card = page.locator('[data-auto-delete-expires]'); await card.waitFor({ state: 'attached' })
  check(/3 days after the last activity/.test(await card.textContent()), 'Edit session names it')
  await card.scrollIntoViewIfNeeded().catch(() => {}); await shot('edit')
  await page.goto(`${UI}/sessions`); await page.waitForSelector('.content [data-expires-at]')
  check((await page.locator('.content [data-expires-at]').allInnerTexts()).some(t => /^Deletes in \d+ min \(12 hours after the start\)$/.test(t)), 'All sessions names it with its basis')
  check(!await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), 'nothing is wider than the page')
  await shot('all'); await context.close()
}
try { for (const width of [1440, 390]) for (const theme of ['light', 'dark']) await walk(width, theme) } finally { await browser.close() }
console.log(failed.length ? `${failed.length} FAILED` : 'ALL OK')
process.exitCode = failed.length ? 1 : 0
