// Small targets and short words of the session view (#800 review): a filled queue, an approval on a
// phone, the browser bar, the mark on Chat and what a viewer is told.
// Run: UI=https://<host> ID=<session with a live agent and a pending approval> OUT=<dir> PLAYWRIGHT_FROM=… node session-states.mjs
// Role, browser phase and pending flag are edited into the session list on its way to the page.
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, ID, OUT } = process.env
mkdirSync(OUT, { recursive: true })
let failed = 0
const check = (ok, text) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', text) }
const browser = await chromium.launch()
async function open(width, theme, patch) {
  const phone = width === 390
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => check(false, `page error: ${error}`))
  if (patch) await page.route(url => url.pathname === '/api/sessions', async route => { if (route.request().method() !== 'GET') return route.continue(); const answer = await route.fetch(); await route.fulfill({ response: answer, json: (await answer.json()).map(s => s.id === ID ? { ...s, ...patch } : s) }) })
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('.shell')
  await page.goto(`${UI}/s/${ID}`)
  await page.waitForSelector('nav.tabs [data-view]')
  await page.waitForTimeout(700)
  return page
}
const boxes = (page, selector) => page.locator(selector).evaluateAll(all => all.filter(e => e.checkVisibility()).map(e => { const r = e.getBoundingClientRect(); return { text: e.textContent.trim() || e.ariaLabel, top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } }))
const cut = (page, selector) => page.locator(selector).evaluateAll(all => all.filter(e => e.checkVisibility() && e.scrollWidth > e.clientWidth + 1).map(e => e.textContent.trim()))

await Promise.all([[1440, 'light'], [390, 'light'], [390, 'dark']].map(async ([width, theme]) => {
  const page = await open(width, theme), min = width === 390 ? 44 : 24
  await page.waitForSelector('[data-approval]')
  const answers = await boxes(page, '[data-approval] .perm-actions button')
  check(answers[0].text === 'Allow' && answers[1].text === 'Deny' && answers[0].top === answers[1].top && answers.every(a => a.h >= min && a.w >= min), `Allow and Deny lead, side by side, ${width} ${theme} ${JSON.stringify(answers.map(a => [a.text, a.w, a.h]))}`)
  await page.fill('[data-workspace-composer] textarea', 'And run the suite ten times when it is fixed.')
  await page.click('[data-composer-send]')
  await page.waitForSelector('[data-pending-interrupt]')
  const queue = await boxes(page, '[data-pending-message] button')
  check(queue.length >= 2 && queue.every(b => b.h >= min && b.w >= min), `queue buttons ${width} ${theme} ${JSON.stringify(queue.map(b => [b.text, b.w, b.h]))}`)
  await page.locator('[data-pending-message]').last().scrollIntoViewIfNeeded()
  await page.screenshot({ path: `${OUT}/queue-${width}-${theme}.png` })
  if (width === 390) {
    await page.click('[data-view="files"]')
    await page.waitForSelector('[data-chat-waiting]')
    const ratio = await page.locator('[data-chat-waiting]').evaluate(el => {
      const rgb = c => { const x = document.createElement('canvas').getContext('2d'); x.fillStyle = c; x.fillRect(0, 0, 1, 1); return [...x.getImageData(0, 0, 1, 1).data] }
      const lum = c => rgb(c).slice(0, 3).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4 }).reduce((a, v, i) => a + v * [.2126, .7152, .0722][i], 0)
      const by = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + .05) / (y + .05) }
      const s = getComputedStyle(el), bar = getComputedStyle(el.closest('[data-session-bar]')).backgroundColor
      return { outline: by(s.borderTopColor, bar), fill: by(s.backgroundColor, bar), sign: by(s.color, s.backgroundColor) }
    })
    check(Math.max(ratio.outline, ratio.fill) >= 3 && ratio.sign >= 4.5, `mark on Chat ${theme} ${JSON.stringify(ratio, (k, v) => typeof v === 'number' ? +v.toFixed(1) : v)}`)
    await page.screenshot({ path: `${OUT}/mark-${width}-${theme}.png` })
  }
}))
await Promise.all([
  ...[390, 1440].map(async width => {
    const page = await open(width, 'light', { browser: { phase: 'Running' } })
    if (await page.locator('[data-session-split]').getAttribute('data-pane') !== 'browser') await page.click('[data-view="browser"]')
    await page.waitForSelector('.browser-state')
    check(!(await cut(page, '.browser-mark, .browser-state, .browser-strip button')).length, `nothing cut in the browser bar at ${width}: ${await page.locator('.browser-strip').innerText().then(t => t.replace(/\n+/g, ' | '))}`)
    if (await page.locator('[data-browser-stop]').count()) check(await page.locator('[data-browser-stop]').getAttribute('aria-label') === 'Stop the agent', 'Stop keeps its full name')
    await page.screenshot({ path: `${OUT}/browser-${width}.png` })
  }),
  ...[[false, 'Read-only'], [true, 'Read-only · Waiting for the owner or a collaborator']].map(async ([questionPending, words]) => {
    const page = await open(390, 'light', { accessRole: 'Viewer', sharedBy: 'bob', questionPending })
    await page.waitForFunction(text => document.querySelector('[data-watching]')?.textContent === text, words)
    check(true, `a viewer reads "${words}"`)
    await page.screenshot({ path: `${OUT}/viewer-${questionPending ? 'waiting' : 'plain'}-390.png` })
  })
])
await browser.close()
process.exit(failed ? 1 : 0)
