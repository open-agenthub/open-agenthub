// The session view with real keys (#800 review): find behind a covering pane, the browser window asked
// back, focus into and out of panes, the model picker, the separator, and a session that ends.
// Run: UI=https://<host> ID=<session with a live agent, idle or waiting> PLAYWRIGHT_FROM=… OUT=<dir> node session-keys.mjs
// The browser phase and the end of the session are edited into the session list on its way to the page.
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, ID, OUT } = process.env
mkdirSync(OUT, { recursive: true })
let failed = 0
const check = (ok, text) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', text) }
const browser = await chromium.launch()
async function open(width) {
  const phone = width === 390
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })
  const page = await context.newPage(), patch = {}
  page.setDefaultTimeout(7000)
  page.on('pageerror', error => check(false, `page error ${width}: ${error}`))
  await page.route(url => url.pathname === '/api/sessions', async route => { if (route.request().method() !== 'GET') return route.continue(); const answer = await route.fetch(); await route.fulfill({ response: answer, json: (await answer.json()).map(s => s.id === ID ? { ...s, ...patch } : s) }) })
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('.shell')
  const go = async () => { await page.goto(`${UI}/s/${ID}`); await page.waitForSelector('nav.tabs [data-view]'); await page.waitForTimeout(700) }
  await go()
  return { page, patch, go, view: () => page.locator('[data-session-split]').getAttribute('data-pane'), at: () => page.evaluate(() => { const e = document.activeElement; return e.dataset.view || (e.hasAttribute('data-session-pane') ? 'pane' : e.hasAttribute('data-find-input') ? 'find' : e.hasAttribute('data-model-switch-toggle') ? 'chip' : e.dataset.modelSwitchOption ? 'option' : e === document.body ? 'body' : e.closest('[data-session-pane]') ? 'in the pane' : e.tagName) }) }
}
// Two groups: eight windows at once overload a dev server and time out.
await Promise.all([
  ...[1163, 1024, 390].map(async width => {
    const { page, view, at } = await open(width)
    await page.click('[data-view="files"]')
    if (await page.locator('[data-find-toggle]').count()) await page.click('[data-find-toggle]')
    else { await page.locator('[data-session-bar] [data-session-menu-toggle]').last().click(); await page.click('[data-find-menu]') }
    await page.waitForTimeout(300)
    check(await view() === 'chat' && await at() === 'find', `find by click shows the chat and has the focus at ${width}`)
    await page.screenshot({ path: `${OUT}/find-${width}.png` })
    await page.keyboard.press('Escape')
    await page.click('[data-view="files"]')
    await page.keyboard.press('Control+f')
    await page.waitForTimeout(300)
    check(await view() === 'chat' && await at() === 'find', `find by Ctrl+F shows the chat and has the focus at ${width}`)
  }),
  ...[1440, 1164].map(async width => {
    const { page, at } = await open(width)
    await page.locator('[data-view="files"]').focus()
    await page.keyboard.press('Enter')
    await page.waitForTimeout(300)
    check(await at() === 'pane', `Enter opens Files and takes the focus along at ${width}`)
    await page.screenshot({ path: `${OUT}/pane-focus-${width}.png` })
    await page.keyboard.press('Tab')
    check(await at() === 'in the pane', `Tab reaches the content of the pane at ${width}`)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
    check(await at() === 'files', `Escape returns to the button at ${width}`)
    await page.click('[data-view="files"]')
    const seam = page.locator('[data-session-split] [role="separator"]'), now = async () => { const [value, max] = await seam.evaluate(e => [e.ariaValueNow, e.ariaValueMax].map(Number)); const real = await page.evaluate(() => 100 * document.querySelector('[data-session-pane]').getBoundingClientRect().width / document.querySelector('[data-session-split]').clientWidth); return { value, max, real: Math.round(real) } }
    await seam.focus()
    await page.keyboard.press('End')
    const end = await now()
    await page.keyboard.press('ArrowLeft')
    const left = await now()
    check(Math.abs(end.value - end.real) <= 1 && end.value === end.max && Math.abs(end.value - left.value - 5) <= 1 && Math.abs(left.value - left.real) <= 1, `the separator says what it does at ${width} ${JSON.stringify({ end, left })}`)
    const hit = await seam.evaluate(e => { const r = e.getBoundingClientRect(), y = r.top + 200, mid = r.left + r.width / 2; let n = 0; for (let x = mid - 20; x <= mid + 20; x++) if (document.elementFromPoint(x, y) === e) n++; return n })
    check(hit >= 24, `the separator can be hit over ${hit} px at ${width}`)
  })
])
await Promise.all([
  (async () => {
    const { page, at } = await open(1440)
    await page.click('[data-model-switch-toggle]')
    await page.locator('[data-model-switch-option]').first().focus()
    await page.keyboard.press('Escape')
    check(await at() === 'chip', 'Escape in the model picker returns to its button')
    await page.keyboard.press('Enter')
    await page.locator('[data-model-switch-input]').focus()
    for (let i = 0; i < 3 && await page.locator('[data-model-switch-pop]').count(); i++) await page.keyboard.press('Tab')
    check(!await page.locator('[data-model-switch-pop]').count(), 'Tab out of the model picker closes it')
  })(),
  (async () => {
    const { page, patch, go, view } = await open(1440)
    patch.browser = { phase: 'Running' }
    await go()
    for (const way of ['the bar', 'Bring back', 'closing the window']) {
      const opened = page.context().waitForEvent('page')
      if (await view() !== 'browser') await page.click('[data-view="browser"]')
      await page.getByRole('button', { name: 'Pop out' }).click()
      const child = await opened
      await page.click('[data-view="files"]')
      if (way === 'the bar') await page.click('[data-view="browser"]')
      else if (way === 'Bring back') await page.locator('.browser-return button').click()
      else await child.close()
      await page.waitForTimeout(900)
      check(child.isClosed() && await view() === (way === 'closing the window' ? 'files' : 'browser'), `popped out, then Files, then ${way}: shows ${await view()}`)
    }
  })(),
  (async () => {
    const { page, patch, view } = await open(1024)
    await page.click('[data-view="terminal"]')
    await page.click('[data-terminal-tab="shell"]')
    patch.phase = 'Succeeded'
    await page.locator('[data-terminal-tab="shell"]').waitFor({ state: 'detached', timeout: 12000 })
    check(await view() === 'terminal' && await page.locator('[data-terminal-tab="agent"]').getAttribute('aria-pressed') === 'true', 'a session that ends falls back from the shell to the agent')
    await page.screenshot({ path: `${OUT}/ended-1024.png` })
  })()
])
await browser.close()
process.exit(failed ? 1 : 0)
