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
    // The last line itself, whole and not covered by anything: a box above the window has a bottom edge too.
    const lastLine = () => box.evaluate(e => {
      const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT)
      let text; while (walker.nextNode()) if (walker.currentNode.data.trim()) text = walker.currentNode
      const range = document.createRange(), end = text.data.trimEnd().length
      range.setStart(text, text.data.lastIndexOf('\n', end - 1) + 1); range.setEnd(text, end)
      const r = range.getBoundingClientRect(), hit = y => e.contains(document.elementFromPoint(r.left + 3, y))
      return { text: range.toString(), top: Math.round(r.top), bottom: Math.round(r.bottom), of: innerHeight, seen: r.top >= 0 && r.bottom <= innerHeight && hit(r.top + 2) && hit(r.bottom - 2) }
    })
    const settled = async () => { for (let was, now; (now = await box.evaluate(e => `${e.scrollTop} ${e.getBoundingClientRect().top}`)) !== was; was = now) await page.waitForTimeout(80) }
    // At the end of the box the same keys move the page on: by lines there, a page would jump past it.
    for (let i = 0; i < 90; i++) {
      const rest = await box.evaluate(e => e.scrollHeight - e.scrollTop - e.clientHeight)
      if (rest <= 1 && (await lastLine()).seen) break
      await page.keyboard.press(rest > 1 && i % 2 === 0 ? 'PageDown' : 'ArrowDown')
      await settled()
    }
    await settled()
    const end = await lastLine()
    check(end.seen && end.text.startsWith('80. '), `${width} ${key}: the arrow and page keys reach its last line, on screen ${JSON.stringify(end)}`)
    check(await chosen() === was && was === key, `${width} ${key}: it is still the selected card (${await chosen()})`)
    if (key === cards.at(-1).key || width === 1440) await page.screenshot({ path: `${OUT}/inbox-keys-${process.env.ENGINE || 'chromium'}-${width}-${key.replace(/\W/g, '-')}.png` })
    // The box grows until the text fits: the stop stays under the reader and goes when they leave.
    await box.evaluate(e => { e.style.maxHeight = 'none' })
    await page.waitForTimeout(150)
    const held = await box.evaluate(e => e === document.activeElement && e.tabIndex === 0)
    await page.keyboard.press('Tab')
    check(held && await box.getAttribute('tabindex') === null, `${width} ${key}: once it fits, the stop goes when the focus leaves`)
    await box.evaluate(e => { e.style.maxHeight = '' })
    await page.waitForTimeout(150)
  }
  check(!sent.length, `${width} none of these keys answered anything ${sent}`)
  await context.close()
}
await browser.close()
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exitCode = failed ? 1 : 0
