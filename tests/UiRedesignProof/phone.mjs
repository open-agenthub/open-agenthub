// The session view on a phone (#783): the name keeps its row and the bar stays one line with every
// view, the warning and ⋯ in it. The rig has no browser and no expired secret, so those two are
// written into the session list's answer. The session itself is a real one.
// Then, with touch gestures: the bars while reading, the open keyboard, the browser above the chat and
// a real open question as a sheet. The rig's sessions have no long conversation, so that is written
// into the answer too, and the keyboard is a page made shorter, as Chrome on Android does it.
// Run: UI=https://<host> ID=<session id> ASKING=<id of a session with an open question> OUT=<dir> PLAYWRIGHT_FROM=<file next to node_modules> node phone.mjs
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, ID, ASKING, OUT } = process.env
mkdirSync(OUT, { recursive: true })
const full = { browser: { phase: 'Running' }, repoUrl: 'https://example.com/shop/web.git', repos: [{ url: 'https://example.com/shop/web.git' }], secretsPendingRestart: true }
const talk = { source: 'native', conversationId: 'proof', offset: 0, nextOffset: 40, length: 40, entries: Array.from({ length: 40 }, (_, i) => ({ role: i % 4 ? 'assistant' : 'user', text: `Line ${i}. The checkout test fails about one run in five, because it clicks before the shipping price has loaded.` })) }
const browser = await chromium.launch()
async function open({ width = 390, theme = 'light', id = ID, more = {}, conversation }) {
  const context = await browser.newContext({ viewport: { width, height: 844 }, ignoreHTTPSErrors: true, isMobile: true, hasTouch: true, colorScheme: theme, reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  await page.route('**/api/sessions', async route => {
    if (route.request().method() !== 'GET') return route.continue()
    const answer = await route.fetch()
    await route.fulfill({ response: answer, json: (await answer.json()).map(s => s.id === id ? { ...s, ...more } : s) })
  })
  if (conversation) await page.route('**/conversation*', route => {
    const rest = new URL(route.request().url()).searchParams.get('offset') === '40'
    return route.fulfill({ json: rest ? { ...conversation, offset: 40, entries: [] } : conversation })
  })
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('.shell')
  await page.goto(`${UI}/s/${id}`)
  await page.waitForSelector('[data-session-bar]')
  const touch = await context.newCDPSession(page)
  // Single touch events: Input.synthesizeScrollGesture reports success for touch and scrolls nothing.
  // A longer way is several swipes, as with a thumb.
  const finger = (type, y) => touch.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: 190, y }] })
  page.swipe = async (by, from = 130, to = 430) => {
    for (let left = Math.abs(by); left > 0; left -= to - from) {
      const way = Math.min(left, to - from), start = by > 0 ? to : from
      await finger('touchStart', start)
      for (let done = 0; done < way;) { done = Math.min(way, done + 20); await finger('touchMove', start + (by > 0 ? -done : done)); await page.waitForTimeout(8) }
      await page.waitForTimeout(80) // resting before it lifts: no momentum, so the way is known
      await finger('touchEnd')
    }
  }
  return page
}
const seen = page => page.evaluate(() => Object.fromEntries(Object.entries({ name: '.phone-head', bar: '[data-session-bar]', composer: '[data-workspace-composer]', back: '[data-show-bars]', picture: '[data-browser-pane]', chat: '.chat-side' })
  .map(([k, q]) => { const e = document.querySelector(q), r = e?.getBoundingClientRect(); return [k, Boolean(r?.height && getComputedStyle(e).visibility !== 'hidden' && r.bottom > 0 && r.top < innerHeight)] })))
const bars = { name: true, bar: true, composer: true, back: false }, gone = { name: false, bar: false, composer: false, back: true }
const expectSeen = async (page, wanted, say) => { await page.waitForTimeout(250); const now = await seen(page); assert.deepEqual(Object.fromEntries(Object.keys(wanted).map(k => [k, now[k]])), wanted, say) }

async function reading(theme) {
  const page = await open({ theme, conversation: talk })
  await page.waitForSelector('.timeline >> text=Line 39')
  const room = () => page.locator('.conversation-scroll').evaluate(e => e.clientHeight)
  await expectSeen(page, bars, 'at the end')
  const before = await room()
  await page.swipe(-1800); await expectSeen(page, bars, 'on the way up')
  await page.swipe(400); await expectSeen(page, gone, 'reading on')
  const after = await room()
  await page.screenshot({ path: `${OUT}/reading-${theme}.png` })
  await page.swipe(-60); await expectSeen(page, bars, 'a little up')
  await page.swipe(300); await expectSeen(page, gone)
  await page.locator('[data-show-bars]').tap()
  await expectSeen(page, bars, 'the button')
  assert.ok(await page.evaluate(() => document.activeElement?.matches('.message-composer textarea')), 'ready to write')
  await page.swipe(200); await expectSeen(page, bars, 'not while the composer has the focus')
  await page.setViewportSize({ width: 390, height: 480 })
  await expectSeen(page, { name: false, bar: false, composer: true }, 'keyboard open')
  await page.screenshot({ path: `${OUT}/keyboard-${theme}.png` })
  await page.setViewportSize({ width: 390, height: 844 })
  await expectSeen(page, bars, 'keyboard closed')
  await page.evaluate(() => document.activeElement.blur())
  await page.swipe(150); await expectSeen(page, gone)
  // To the end in small steps: the bars return once, and the last line is still on the screen.
  const states = []
  for (let i = 0; i < 12; i++) { await page.swipe(250); await page.waitForTimeout(120); states.push((await seen(page)).bar) }
  assert.ok(states.indexOf(true) >= 0 && !states.slice(states.indexOf(true)).includes(false), `no flicker at the end: ${states}`)
  assert.ok(await page.locator('.conversation-scroll').evaluate(e => e.scrollHeight - e.scrollTop - e.clientHeight < 48), 'still at the end')
  // Copy and Quote answer 22 px around their middle, although they are drawn smaller (#654).
  const missed = await page.evaluate(() => [...document.querySelectorAll('.message-actions button')].filter(b => { const r = b.getBoundingClientRect(); return r.top > 60 && r.bottom < 550 }).flatMap(b => { const r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
    return [[0, -21], [0, 21], [-21, 0], [21, 0]].filter(([dx, dy]) => document.elementFromPoint(x + dx, y + dy)?.closest('button') !== b).map(d => `${b.textContent} ${d}`) }))
  assert.deepEqual(missed, [], 'the touch area of Copy and Quote')
  console.log(theme, `reading gives the conversation ${before} -> ${after} px; back by scrolling, by the button and at the end`)
}
async function above(theme) {
  const page = await open({ theme, conversation: talk, more: { browser: { phase: 'Running' } } })
  await page.waitForSelector('[data-browser-pane]')
  await expectSeen(page, { ...bars, picture: true, chat: true })
  const box = await page.locator('.companion-side').boundingBox()
  assert.ok(box.width === 390 && box.height > 240 && box.height < 400, JSON.stringify(box))
  await page.screenshot({ path: `${OUT}/browser-${theme}.png` })
  await page.locator('.message-composer textarea').tap()
  await page.setViewportSize({ width: 390, height: 480 })
  await expectSeen(page, { composer: true, picture: false, chat: true }, 'typing hides the picture')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('[data-browser-cover]').tap()
  await expectSeen(page, { name: true, bar: true, picture: true, chat: false }, 'full screen')
  await page.locator('[data-browser-cover]').tap()
  await expectSeen(page, { picture: true, chat: true })
  console.log(theme, 'browser above the chat', JSON.stringify(box))
}
async function reader(theme) {
  const page = await open({ theme, conversation: talk, more: { accessRole: 'Viewer', sharedBy: 'bob' } })
  await page.waitForSelector('.timeline >> text=Line 39')
  assert.equal(await page.locator('[data-head-role]').innerText(), 'Viewer')
  await page.screenshot({ path: `${OUT}/viewer-${theme}.png` })
  await page.swipe(-1800); await page.swipe(400)
  await expectSeen(page, { name: false, bar: false, back: true })
  assert.equal((await page.locator('[data-show-bars]').innerText()).trim(), 'Read-only')
  await page.screenshot({ path: `${OUT}/viewer-reading-${theme}.png` })
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 })
    const [jump, back] = [await page.locator('.jump-latest').boundingBox(), await page.locator('[data-show-bars]').boundingBox()]
    assert.ok(jump.x >= 0 && jump.x + jump.width + 8 <= back.x, `the two buttons stand apart at ${width} px`)
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('[data-show-bars]').tap()
  await expectSeen(page, { name: true, bar: true, back: false })
  // A share link needs a licence to be made, so its answers are written in; the page is the real one.
  const link = await page.context().newPage()
  await link.route('**/api/shared/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/session')) return route.fulfill({ json: { id: ID, title: 'Fix flaky checkout test', phase: 'Running', mode: 'Interactive', agent: 'Claude', authMode: 'Subscription', uiMode: 'terminal', accessRole: 'Viewer', sharedBy: 'bob', repos: [] } })
    if (path.endsWith('/conversation')) return route.fulfill({ json: new URL(route.request().url()).searchParams.get('offset') === '40' ? { ...talk, offset: 40, entries: [] } : talk })
    return route.fulfill({ json: path.endsWith('/files') ? [] : {} })
  })
  await link.goto(`${UI}/shared/proof`)
  await link.waitForSelector('.timeline >> text=Line 39')
  assert.equal(await link.locator('[data-phone-head] .title').innerText(), 'Fix flaky checkout test')
  assert.equal(await link.locator('[data-head-role]').innerText(), 'Viewer')
  await link.screenshot({ path: `${OUT}/share-link-${theme}.png` })
  console.log(theme, 'a reader sees "Viewer" next to the name and "Read-only" while the bars are away')
}
async function smallest(theme) {
  const page = await open({ theme, width: 320, conversation: talk, more: full })
  await page.waitForSelector('[data-browser-pane]')
  const chip = page.locator('.composer-card [data-model-switch-toggle]')
  assert.ok(await chip.locator('.mark').isVisible() && !await chip.locator('.value').isVisible())
  assert.match(await chip.getAttribute('aria-label'), /^Model: .{3}/)
  await page.screenshot({ path: `${OUT}/smallest-${theme}.png` })
  console.log(theme, '320 px: the model is an icon with its full name for a screen reader')
}
async function question(theme) {
  const page = await open({ theme, id: ASKING, conversation: talk })
  await page.waitForSelector('[data-decision-sheet]')
  await expectSeen(page, { ...bars, composer: false })
  const found = await page.evaluate(() => { const box = q => document.querySelector(q).getBoundingClientRect(); const sheet = box('[data-decision-sheet]'); return { gap: Math.round(box('[data-session-bar]').top - sheet.bottom), left: sheet.left, width: sheet.width,
    small: [...document.querySelectorAll('[data-decision-sheet] :is(button, textarea)')].filter(e => e.getBoundingClientRect().height < 44).map(e => e.textContent || e.placeholder) } })
  assert.deepEqual(found, { gap: 0, left: 0, width: 390, small: [] })
  await page.screenshot({ path: `${OUT}/question-${theme}.png` })
  await page.swipe(-600, 90, 250); await page.swipe(300, 90, 250); await expectSeen(page, { name: true, bar: true, back: false }, 'an open question keeps the bars')
  // The way of the focus: Later -> the draft, back -> the question, an answer -> the composer's box.
  const at = () => page.evaluate(() => { const e = document.activeElement; return e.dataset.decisionHeading !== undefined ? 'question' : e.matches('.message-composer textarea') ? 'draft' : e.matches('.message-composer') ? 'composer' : e.closest('[data-decision-sheet]') ? `sheet: ${(e.textContent || e.placeholder).trim()}` : e.matches('.jump-latest') ? 'jump to latest' : e.closest('.timeline') ? 'message' : e.closest('[data-session-bar]') ? 'bar' : e.tagName })
  const way = []
  const step = async (name, act) => { await act(); await page.waitForTimeout(150); way.push(`${name} -> ${await at()}`) }
  await step('Later', () => page.locator('[data-decision-later]').tap())
  await expectSeen(page, bars, 'set aside')
  await page.keyboard.type('half a sentence')
  await page.screenshot({ path: `${OUT}/focus-1-later-${theme}.png` })
  await step('Shift+Tab', () => page.keyboard.press('Shift+Tab'))
  await step('Review', () => page.locator('[data-decision-review]').press('Enter'))
  await page.screenshot({ path: `${OUT}/focus-2-review-${theme}.png` })
  await step('Tab', () => page.keyboard.press('Tab'))
  await step('Shift+Tab', () => page.keyboard.press('Shift+Tab'))
  await step('Shift+Tab', () => page.keyboard.press('Shift+Tab'))
  await step('Shift+Tab', () => page.keyboard.press('Shift+Tab'))
  // The hub's question stays open for the next run: the answer goes to a stand-in, and so does the list after it.
  await page.route('**/decisions/*/answer', route => route.fulfill({ status: 204 }))
  await page.route(`**/sessions/${ASKING}/decisions`, route => route.fulfill({ json: [] }))
  await page.locator('[data-decision-option="0"]').focus()
  await step('answer', () => page.keyboard.press('Enter'))
  await expectSeen(page, bars, 'answered')
  await page.screenshot({ path: `${OUT}/focus-3-answered-${theme}.png` })
  await step('Tab', () => page.keyboard.press('Tab'))
  assert.equal(await page.inputValue('.message-composer textarea'), 'half a sentence', 'the draft is still there')
  console.log(theme, way.join(' | '))
  assert.deepEqual(way, ['Later -> draft', 'Shift+Tab -> jump to latest', 'Review -> question', 'Tab -> sheet: Yes, push it', 'Shift+Tab -> sheet: Later', 'Shift+Tab -> jump to latest', 'Shift+Tab -> message', 'answer -> composer', 'Tab -> draft'])
  console.log(theme, 'question sheet at the bottom; "Later" brings the composer back')
}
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
  for (const step of [reading, above, reader, smallest, question]) await Promise.all(['light', 'dark'].map(step))
} finally { await browser.close() }
