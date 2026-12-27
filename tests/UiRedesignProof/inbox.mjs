// The Inbox (#783) on the real backend: layout at both widths and themes, then one answer, one tool
// approval and the deletion of old failures, each checked against the API afterwards.
// Run: UI=… OUT=… API=<rig>/api.mjs PLAYWRIGHT_FROM=… node inbox.mjs   (after seed.mjs)
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, OUT } = process.env
mkdirSync(OUT, { recursive: true })
let failed = 0
const check = (ok, text) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', text) }
const api = path => { const out = execFileSync('node', [process.env.API, 'alice', 'GET', path], { encoding: 'utf8', env: { ...process.env, MAX: '200000' } }); return JSON.parse(out.slice(out.indexOf(' ') + 1)) }

async function open(browser, theme, width) {
  const phone = width === 390
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage()
  page.on('pageerror', error => check(false, `page error: ${error}`))
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('[data-inbox-item]')
  const layout = await page.evaluate(min => ({
    sideways: document.scrollingElement.scrollWidth - innerWidth,
    small: [...document.querySelectorAll('.home button, .home input')].filter(el => el.checkVisibility()).map(el => [el.textContent.trim().slice(0, 24), Math.round(el.getBoundingClientRect().height)]).filter(([, h]) => h < min)
  }), phone ? 44 : 24)
  check(layout.sideways <= 0 && !layout.small.length, `layout ${width} ${theme} ${JSON.stringify(layout)}`)
  await page.screenshot({ path: join(OUT, `inbox-${width}-${theme}.png`) })
  await page.locator('.home').evaluate(el => el.scrollTo(0, el.scrollHeight))
  await page.waitForTimeout(150)
  await page.screenshot({ path: join(OUT, `inbox-end-${width}-${theme}.png`) })
  return page
}
const browser = await chromium.launch()
const [page] = await Promise.all([['light', 1440], ['dark', 1440], ['light', 390], ['dark', 390]].map(([theme, width]) => open(browser, theme, width)))

check(await page.locator('[data-inbox-section="yourTurn"]').innerText().then(t => t.includes('Research trade fairs')), 'a finished turn is under Your turn')
check(await page.evaluate(() => document.activeElement.hasAttribute('data-needs-you')), 'the questions have the keyboard')
const headline = () => page.locator('[data-inbox-headline]').textContent()
check(await headline() === 'Three agents need an answer', 'headline counts the agents')
// The first press takes the keyboard focus away from the list; nothing may move under the pointer.
const answer = page.getByRole('button', { name: 'Without voucher' })
const before = await answer.boundingBox()
await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2)
await page.mouse.down()
check(JSON.stringify(await answer.boundingBox()) === JSON.stringify(before), 'the button stays put between press and release')
await page.mouse.up()
await page.getByRole('button', { name: 'Allow once' }).click()
await page.waitForFunction(() => document.querySelector('[data-inbox-headline]').textContent.startsWith('One agent'))
const left = api('/api/needs-you')
check(left.decisions.length === 1 && left.approvals.length === 0, 'the backend has the answer and the approval')
await page.locator('[data-old-failures-remove]').click()
await page.screenshot({ path: join(OUT, 'inbox-delete-1440-light.png') })
await page.locator('[data-old-failures-confirm-yes]').click()
await page.locator('[data-inbox-old-failures]').waitFor({ state: 'detached' })
check(!api('/api/sessions').some(s => ['Nightly backup check', 'Price import'].includes(s.title)), 'the old failures are gone from the backend')
await browser.close()
process.exit(failed ? 1 : 0)
