// Review points of #788 in a real browser: rows opened with Enter and Space, the phone drawer's
// focus, and a Viewer's sidebar. Sharing needs a licence the rig has not got, so the shared list, and
// only that response, is a stand-in; everything else is the real backend.
// Run like shell.mjs: UI=… OUT=… PLAYWRIGHT_FROM=… node access.mjs
import { createRequire } from 'node:module'
import { join } from 'node:path'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, OUT } = process.env
let failed = 0
const check = (ok, text) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', text) }
const shared = [{ id: 'shared000001', title: 'Release preparation', mode: 'Interactive', phase: 'Running', agent: 'Claude' }, { id: 'shared000002', title: 'Nightly import', mode: 'Autonomous', phase: 'Failed', failureReason: 'Clone failed', agent: 'Claude' }]
  .map(s => ({ ...s, owner: 'bob', accessRole: 'Viewer', sharedBy: 'bob', sharedViaGroup: 'agenthub:a-group-with-a-very-long-name-indeed', repos: [], createdAt: new Date().toISOString(), lastActivityAt: new Date().toISOString() }))
const browser = await chromium.launch()
async function open(width) {
  const phone = width === 390
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })
  await context.addInitScript(() => localStorage.setItem('agenthub.theme', 'light'))
  const page = await context.newPage()
  await page.route('**/api/sessions/shared', route => route.fulfill({ json: shared }))
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('[data-session-row]', { state: 'attached' })
  return page
}
const active = page => page.evaluate(() => { const el = document.activeElement; return { label: el.getAttribute('aria-label') || el.textContent.trim(), toggle: el.hasAttribute('data-navigation-toggle'), ring: getComputedStyle(el).outlineStyle !== 'none', inDrawer: Boolean(el.closest('[data-sidebar]')) } })

async function desktop() {
  const page = await open(1440)
  for (const [key, id] of [['Enter', null], ['Space', 'shared000001']]) {
    await page.goto(UI + '/sessions')
    const row = page.locator(id ? `[data-session-item="${id}"] [data-session-open]` : '[data-session-open]').first()
    await row.waitFor()
    const target = await row.evaluate(el => el.closest('[data-session-item]').dataset.sessionItem)
    // Reached by tabbing, not by a scripted focus, so an unreachable row fails here.
    for (let i = 0; i < 120 && !(await row.evaluate(el => el === document.activeElement)); i++) await page.keyboard.press('Tab')
    check(await row.evaluate(el => el === document.activeElement) && (await active(page)).ring, `Tab reaches ${id ? "a Viewer's row" : 'the first row'} with a visible ring`)
    await page.keyboard.press(key)
    await page.waitForURL(`**/s/${target}`)
    check(true, `${key} opens it`)
  }
  await page.goto(UI + '/sessions')
  const sidebarRow = page.locator('[data-session-row="shared000002"]')
  check(/^Viewer/.test(await sidebarRow.locator('.meta').innerText()), 'the sidebar shows the role next to a failure')
  check(/Viewer, shared by bob via group .*very-long-name-indeed/.test(await sidebarRow.locator('[data-session-pick]').getAttribute('title')), 'and names the whole share in the details')
  await sidebarRow.scrollIntoViewIfNeeded()
  await page.screenshot({ path: join(OUT, 'viewer-1440-light.png') })
  await page.keyboard.press('Control+k'); await page.keyboard.type('up'); await page.locator('h2').click(); await page.locator('.side-search .results').waitFor({ state: 'detached' }); await page.locator('[data-nav="routines"]').click()
  check(await page.locator('[data-query-clear]').isVisible(), 'a search that is still on is named above the list')
  await page.locator('[data-query-clear]').click()
  check(await page.locator('[data-session-item]').count() === 1, 'and can be cleared there')
}
async function phone() {
  const page = await open(390)
  const from = await page.locator('[data-session-row]').first().getAttribute('data-session-row')
  for (const path of ['/sessions', `/s/${from}`]) {
    await page.goto(UI + path)
    const toggle = page.locator('[data-navigation-toggle]:visible')
    await toggle.focus(); await page.keyboard.press('Enter')
    await page.waitForTimeout(100)
    check((await active(page)).label === 'Close navigation', `${path.slice(0, 9)}: focus moves into the drawer`)
    let inside = true
    for (let i = 0; i < 60; i++) { await page.keyboard.press('Tab'); const at = await active(page); if (!at.inDrawer && at.label && await page.evaluate(() => document.activeElement !== document.body)) inside = false }
    check(inside, 'sixty tabs never reach the page behind')
    // From a closed menu's button, which used to swallow the key.
    await page.locator('.side [data-account-menu] .menu-btn').focus()
    await page.keyboard.press('Escape')
    await page.waitForTimeout(100)
    check((await active(page)).toggle, 'Escape returns the focus to the opener')
  }
  await page.goto(UI + '/routines')
  await page.locator('[data-phone-search]').click()
  check(await page.evaluate(() => document.activeElement.getAttribute('role')) === 'combobox', 'search from the bottom bar lands in the field')
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape')
  await page.locator('[data-phone-new]').click()
  check(await page.locator('[data-schedule]').isVisible(), 'New routine opens the form with the schedule')
}
await Promise.all([desktop(), phone()])
await browser.close()
process.exit(failed ? 1 : 0)
