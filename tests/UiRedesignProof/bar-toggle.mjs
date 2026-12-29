// The owner's phone points of #826: the open pane's button closes it, Files has the whole width, and the
// session list shows a green dot with "Running · <agent>".
// Run: UI=https://<host> ID=<session with files> OUT=<dir> PLAYWRIGHT_FROM=<file next to node_modules> node bar-toggle.mjs
// The session's phase, browser, repository and agent are edited into the list on its way to the page, so
// that all four panes are offered without a running pod. The files are the hub's own.
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, ID, OUT } = process.env
mkdirSync(OUT, { recursive: true })
let failed = 0
const check = (ok, text) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', text) }
const patch = { phase: 'Running', questionOpen: false, questionPending: false, failureReason: null, agent: 'Claude', uiMode: 'terminal', browser: { phase: 'Running' }, repos: [{ url: 'https://git.example.com/acme/app.git' }] }
const browser = await chromium.launch()
for (const [width, theme] of [[390, 'light'], [390, 'dark'], [320, 'light'], [320, 'dark'], [1440, 'light'], [1440, 'dark']]) {
  const phone = width < 500, tag = `${width} ${theme}`
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage()
  page.setDefaultTimeout(9000)
  page.on('pageerror', error => check(false, `${tag}: page error ${error}`))
  await page.route(url => url.pathname === '/api/sessions', async route => {
    if (route.request().method() !== 'GET') return route.continue()
    const answer = await route.fetch()
    await route.fulfill({ response: answer, json: (await answer.json()).map(s => s.id === ID ? { ...s, ...patch } : s) })
  })
  const shot = name => page.screenshot({ path: `${OUT}/${name}-${width}-${theme}.png` })
  const press = async name => { await page.locator(`nav.tabs [data-view="${name}"]`)[phone ? 'tap' : 'click'](); await page.waitForTimeout(250) }
  const view = () => page.locator('[data-session-split]').getAttribute('data-pane')
  const wide = selector => page.evaluate(s => { const r = document.querySelector(s).getBoundingClientRect(); return { left: r.left, right: innerWidth - r.right, width: r.width } }, selector)
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('[data-session-row]', { state: 'attached' })
  await page.goto(`${UI}/s/${ID}`)
  await page.waitForSelector('nav.tabs [data-view="browser"]')
  await page.waitForTimeout(600)
  if (await view() !== 'chat') await press('chat')
  for (const name of ['files', 'browser', 'changes', 'terminal']) {
    await press(name)
    const opened = await view()
    await shot(`open-${name}`)
    await press(name)
    check(opened === name && await view() === 'chat' && await page.locator('.chat-side').isVisible(), `${tag}: ${name} opens and its button closes it`)
  }
  await press('files')
  await page.waitForSelector('[data-file]')
  if (phone) {
    const list = await wide('.file-rail')
    check(list.left <= 10 && list.right <= 10 && !await page.locator('.file-main').isVisible(), `${tag}: the list has the whole width ${JSON.stringify(list)}`)
    await page.locator('[data-file]').last().tap()
    await page.waitForTimeout(500)
    const file = await wide('.file-main')
    check(file.left <= 10 && file.right <= 10 && !await page.locator('.file-rail').isVisible(), `${tag}: an open file has the whole width ${JSON.stringify(file)}`)
    check(await page.evaluate(() => document.activeElement?.hasAttribute('data-files-back')), `${tag}: the focus is on the way back`)
    const cut = await page.evaluate(() => [...document.querySelectorAll('.file-toolbar button')].filter(b => b.getBoundingClientRect().right > innerWidth || b.getBoundingClientRect().height < 44).length)
    check(!cut, `${tag}: the file's buttons fit`)
    await shot('file')
    await page.locator('[data-files-back]').tap()
    check(await page.locator('.file-rail').isVisible() && await page.evaluate(() => document.activeElement?.classList.contains('file-select')), `${tag}: back to the list, focus on the file`)
  } else {
    check(await page.locator('.file-rail').isVisible() && await page.locator('.file-main').isVisible() && !await page.locator('[data-files-back]').isVisible(), `${tag}: list and file side by side`)
  }
  check(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth), `${tag}: nothing scrolls sideways`)
  await press('files')
  if (phone) { await page.locator('[data-phone-head] button').tap(); await page.waitForSelector('#app-sidebar[role="dialog"]'); await page.waitForTimeout(400) }
  const row = page.locator(`[data-session-row="${ID}"]`)
  check(await row.locator('[data-session-line]').textContent() === 'Running · Claude', `${tag}: the list says "${await row.locator('[data-session-line]').textContent()}"`)
  const dot = await row.locator('[data-session-mark="work"]').evaluate(e => { const c = getComputedStyle(e); return { color: c.backgroundColor, radius: c.borderRadius, w: e.getBoundingClientRect().width, h: e.getBoundingClientRect().height } })
  const [r, g, b] = dot.color.match(/\d+/g).map(Number)
  check(g > r && g > b && dot.radius === '50%' && dot.w >= 10 && Math.abs(dot.w - dot.h) < 0.1, `${tag}: a round green mark ${JSON.stringify(dot)}`)
  await shot('list')
  await context.close()
}
await browser.close()
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exitCode = failed ? 1 : 0
