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
  page.setDefaultTimeout(8000)
  // Height and width, for a session called "X" as well: its name is a button of its own size.
  const measure = async state => {
    const layout = await page.evaluate(min => ({
      sideways: document.scrollingElement.scrollWidth - innerWidth,
      small: [...document.querySelectorAll('.home button, .home :is(input, textarea)')].filter(el => el.checkVisibility()).map(el => { const r = el.getBoundingClientRect(); return [el.textContent.trim().slice(0, 24), Math.round(r.width), Math.round(r.height)] }).filter(([, w, h]) => w < min || h < min)
    }), phone ? 44 : 24)
    check(layout.sideways <= 0 && !layout.small.length, `layout ${width} ${theme} ${state} ${JSON.stringify(layout)}`)
  }
  await measure('at rest')
  await page.locator('.link.session').first().evaluate(el => { el.dataset.was = el.textContent; el.textContent = 'X' })
  await measure('with a one-letter name')
  await page.locator('.link.session').first().evaluate(el => { el.textContent = el.dataset.was })
  if (phone) {
    const reason = page.locator('[data-failure-reason]').first()
    check(await reason.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && getComputedStyle(el).whiteSpace !== 'nowrap'), `the failure reason wraps ${theme}`)
    await reason.scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(OUT, `inbox-failure-${width}-${theme}.png`) })
  }
  await page.locator('[data-old-failures-remove]').click()
  await measure('while asking to delete')
  check(await page.evaluate(() => document.activeElement.hasAttribute('data-old-failures-cancel') && document.activeElement.getBoundingClientRect().bottom <= innerHeight), `Cancel has the focus and is on screen ${width} ${theme}`)
  await page.screenshot({ path: join(OUT, `inbox-delete-${width}-${theme}.png`) })
  await page.keyboard.press('Escape')
  check(await page.evaluate(() => document.activeElement.hasAttribute('data-old-failures-remove')), `Escape gives the focus back ${width} ${theme}`)
  await page.locator('[data-old-failures-show]').click()
  await measure('with old failures open')
  await page.locator('[data-old-failures-show]').click()
  await page.locator('.home').evaluate(el => el.scrollTo(0, 0))
  await page.screenshot({ path: join(OUT, `inbox-${width}-${theme}.png`) })
  await page.locator('.home').evaluate(el => el.scrollTo(0, el.scrollHeight))
  await page.waitForTimeout(150)
  await page.screenshot({ path: join(OUT, `inbox-end-${width}-${theme}.png`) })
  return page
}
const browser = await chromium.launch()
const [page] = await Promise.all([['light', 1440], ['dark', 1440], ['light', 390], ['dark', 390]].map(([theme, width]) => open(browser, theme, width)))

check(await page.locator('[data-inbox-section="yourTurn"]').innerText().then(t => t.includes('Research trade fairs')), 'a finished turn is under Your turn')
const headline = () => page.locator('[data-inbox-headline]').textContent()
check(await headline() === 'Three agents need an answer', 'headline counts the agents')
// Real keys on real buttons: Tab to the second option of the LAST decision, then Enter. It must answer
// that card with that option, and open nothing.
const sent = []
page.on('request', request => { if (request.method() === 'POST' && /\/(decisions|permissions)\//.test(request.url())) sent.push(`${new URL(request.url()).pathname} ${request.postData()}`) })
await page.route('**/api/decisions/**', route => route.request().method() === 'POST' && holdAnswers ? route.fulfill({ status: 503, json: { error: 'held by the proof' } }) : route.continue())
let holdAnswers = true
const cards = page.locator('[data-inbox-item^="decision:"]'), last = cards.last(), lastId = (await last.getAttribute('data-inbox-item')).split(':')[1]
for (const key of ['Enter', 'Space']) {
  await last.locator('[data-decision-option="0"]').focus()
  await page.keyboard.press('Tab')
  check(await page.evaluate(() => document.activeElement.dataset.decisionOption) === '1', `Tab reaches the second option (${key})`)
  sent.length = 0
  await page.keyboard.press(key)
  await page.waitForTimeout(300)
  check(sent.length === 1 && sent[0].includes(lastId) && sent[0].includes('"option":1'), `${key} answers the focused card with the focused option: ${sent}`)
  check(new URL(page.url()).pathname === '/', `${key} opens no session`)
  await page.waitForTimeout(300)
  check(await page.evaluate(() => document.activeElement.dataset.decisionOption) === '1', `after a refused answer the focus is back on its button (${key})`)
}
holdAnswers = false
// The first press takes the keyboard focus away from the list; nothing may move under the pointer.
const answer = page.getByRole('button', { name: 'Without voucher' })
const where = await answer.boundingBox()
console.log('     before scrolling the answer is at y', Math.round(where.y), 'of', page.viewportSize().height)
// Raw mouse coordinates do not scroll: the keys above may have moved the first card off the screen.
await answer.scrollIntoViewIfNeeded()
const before = await answer.boundingBox()
sent.length = 0
await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2)
await page.mouse.down()
check(JSON.stringify(await answer.boundingBox()) === JSON.stringify(before), 'the button stays put between press and release')
await page.mouse.up()
await page.waitForTimeout(300)
check(sent.length === 1 && sent[0].includes('"option":0'), `the mouse click sends the answer: ${sent}`)
await page.getByRole('button', { name: 'Allow once' }).click()
await page.waitForTimeout(700)
check(await page.evaluate(() => document.activeElement.hasAttribute('data-needs-you')), 'after an answer the list has the focus')
await page.waitForFunction(() => document.querySelector('[data-inbox-headline]').textContent.startsWith('One agent'))
const left = api('/api/needs-you')
check(left.decisions.length === 1 && left.approvals.length === 0, 'the backend has the answer and the approval')
await page.locator('[data-old-failures-remove]').click()
await page.locator('[data-old-failures-confirm-yes]').click()
await page.locator('[data-inbox-old-failures]').waitFor({ state: 'detached' })
check(!api('/api/sessions').some(s => ['Nightly backup check', 'Price import'].includes(s.title)), 'the old failures are gone from the backend')
await browser.close()
process.exit(failed ? 1 : 0)
