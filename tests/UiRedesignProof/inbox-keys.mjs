// The Inbox by keyboard alone, with more than one screen of questions: a context longer than its box is
// read to its last line and the selected card stays the selected one; so is a long command of an approval.
// The list is this script's own, put in place of /api/needs-you, so nothing in the rig is answered.
// ENGINE=firefox or webkit runs it there.
// Run: UI=… OUT=… API=<rig>/api.mjs PLAYWRIGHT_FROM=… node inbox-keys.mjs   (after seed.mjs)
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
const playwright = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, OUT, API } = process.env
mkdirSync(OUT, { recursive: true })
let failed = 0
const check = (ok, text) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', text) }
const out = execFileSync('node', [API, 'alice', 'GET', '/api/sessions'], { encoding: 'utf8', env: { ...process.env, MAX: '400000' } })
const sessions = JSON.parse(out.slice(out.indexOf(' ') + 1)).slice(0, 4), createdAt = new Date().toISOString()
const lines = (count, text) => Array.from({ length: count }, (_, i) => `${i + 1}. ${text}`).join('\n')
const decision = (n, context) => ({ id: `d${n}`, sessionId: sessions[n].id, sessionTitle: sessions[n].title, owner: 'alice', question: `Question ${n}`, options: ['Yes', 'No'], allowText: true, context, urgency: 'normal', status: 'pending', createdAt, canAnswer: true })
const list = { decisions: [decision(0, 'Short.'), decision(1, lines(80, 'A line of the context.')), decision(2, lines(80, 'Another line.'))],
  approvals: [{ id: 'a1', sessionId: sessions[3].id, sessionTitle: sessions[3].title, tool: 'Bash', summary: lines(80, 'echo a line of the command'), createdAt, canAnswer: true }] }

const browser = await playwright[process.env.ENGINE || 'chromium'].launch()
for (const [width, height] of [[1440, 900], [1024, 700], [390, 844]]) {
  const context = await browser.newContext({ viewport: { width, height }, ignoreHTTPSErrors: true, reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => check(false, `${width} page error ${error}`))
  const sent = []
  page.on('request', r => { if (r.method() !== 'GET' && /decisions|permissions/.test(r.url())) sent.push(r.url()) })
  await page.route('**/api/needs-you', route => route.fulfill({ json: list }))
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('[data-inbox-item]')
  await page.waitForTimeout(500)
  const cards = await page.locator('[data-inbox-item]').evaluateAll(all => all.map(e => { const r = e.getBoundingClientRect(); return { key: e.dataset.inboxItem, left: Math.round(r.left), top: Math.round(r.top), bottom: Math.round(r.bottom) } }))
  check(cards.length >= 4 && cards.every((c, i) => !i || c.left === cards[0].left && c.top >= cards[i - 1].bottom), `${width} the cards stand below one another (${cards.length})`)
  const chosen = () => page.locator('[data-inbox-selected="true"]').evaluateAll(all => all.map(e => e.dataset.inboxItem).join())
  await page.locator('[data-needs-you]').focus()
  while (await chosen() !== cards[0].key) await page.keyboard.press('k')
  for (const { key } of cards) {
    const card = page.locator(`[data-inbox-item="${key}"]`), box = card.locator('.context, .summary')
    // From the list with j, so that the card is the selected one.
    await page.locator('[data-needs-you]').evaluate(e => e.focus({ preventScroll: true }))
    for (let i = 0; i < cards.length && await chosen() !== key; i++) { await page.keyboard.press('j'); await page.waitForTimeout(60) }
    check(await chosen() === key, `${width} j selects ${key}`)
    const over = await box.evaluate(e => e.scrollHeight - e.clientHeight), stop = await box.getAttribute('tabindex')
    if (key === 'decision:d0') { check(over <= 1 && stop === null, `${width} ${key}: a text that fits is no tab stop`); continue }
    check(over > 1 && stop === '0', `${width} ${key}: the long text overflows (${over}px) and is a tab stop`)
    const tall = await box.evaluate(e => e.clientHeight / innerHeight)
    check(tall <= .55, `${width} ${key}: the text ends within half a screen (${tall.toFixed(2)}), ${over}px more to scroll`)
    for (let i = 0; i < 60 && !await box.evaluate(e => e === document.activeElement); i++) await page.keyboard.press('Tab')
    check(await box.evaluate(e => e === document.activeElement), `${width} ${key}: Tab reaches the text`)
    const ring = await box.evaluate(e => { const s = getComputedStyle(e); return [s.outlineStyle, s.outlineWidth] })
    check(ring[0] === 'solid' && parseFloat(ring[1]) >= 2, `${width} ${key}: with a ring ${ring}`)
    const was = await chosen()
    // At the end of the box the same keys move the page on.
    for (let i = 0; i < 60 && await box.evaluate(e => e.scrollHeight - e.scrollTop - e.clientHeight > 1 || e.getBoundingClientRect().bottom > innerHeight); i++) { await page.keyboard.press(i % 2 ? 'ArrowDown' : 'PageDown'); await page.waitForTimeout(40) }
    const end = await box.evaluate(e => { const r = e.getBoundingClientRect(); return { left: Math.round(e.scrollHeight - e.scrollTop - e.clientHeight), bottom: Math.round(r.bottom), of: innerHeight } })
    check(end.left <= 1 && end.bottom <= end.of, `${width} ${key}: the arrow and page keys reach its last line, on screen ${JSON.stringify(end)}`)
    check(await chosen() === was && was === key, `${width} ${key}: it is still the selected card (${await chosen()})`)
    if (key === cards.at(-1).key || width === 1440) await page.screenshot({ path: `${OUT}/inbox-keys-${process.env.ENGINE || 'chromium'}-${width}-${key.replace(/\W/g, '-')}.png` })
  }
  check(!sent.length, `${width} none of these keys answered anything ${sent}`)
  await context.close()
}
await browser.close()
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exitCode = failed ? 1 : 0
