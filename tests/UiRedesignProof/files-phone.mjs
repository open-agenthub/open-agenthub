// Files on a phone and beside the chat (#826): a refused download is told where the person is, every
// button has a size to press, a long name keeps its room, and Back always lands on something visible.
// Run: UI=https://<host> ID=<session with at least three files> OUT=<dir> PLAYWRIGHT_FROM=<file next to node_modules> node files-phone.mjs
// The refusal, the pending download, the pending upload and the long name are edited in on the way to
// the page. The presentation is the hub's own.
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, ID, OUT } = process.env
mkdirSync(OUT, { recursive: true })
let failed = 0
const check = (ok, text) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', text) }
const LONG = 'Quarterly-supplier-comparison-with-all-remarks-from-the-second-review-final-version.pdf'
const browser = await chromium.launch()
for (const [width, theme] of [[390, 'light'], [390, 'dark'], [320, 'light'], [1440, 'light'], [1440, 'dark']]) {
  const phone = width < 500, tag = `${width} ${theme}`, least = phone ? 44 : 24
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage()
  page.setDefaultTimeout(9000)
  page.on('pageerror', error => check(false, `${tag}: page error ${error}`))
  const press = target => phone ? target.tap() : target.click()
  const shot = name => page.screenshot({ path: `${OUT}/${name}-${width}-${theme}.png` })
  const small = () => page.evaluate(min => [...document.querySelectorAll('[data-files-pane] button')].filter(b => b.getClientRects().length).map(b => ({ b, r: b.getBoundingClientRect() }))
    .filter(({ r }) => r.width < min - 0.5 || r.height < min - 0.5 || r.right > innerWidth).map(({ b, r }) => `${b.getAttribute('aria-label') || b.textContent.trim()} ${Math.round(r.width)}x${Math.round(r.height)}`), least)
  const onTop = selector => page.locator(selector).evaluate(e => { const r = e.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return e === hit || e.contains(hit) })
  const present = fileId => page.evaluate(([id, file]) => import('/src/api.js').then(m => m.api.setFilePresentation(id, file)), [ID, fileId])
  let content = 'refuse', release
  await page.route(url => url.pathname.startsWith(`/api/sessions/${ID}/files`), async route => {
    const url = new URL(route.request().url()), method = route.request().method()
    if (method === 'POST') return new Promise(() => {})
    if (method === 'GET' && /\/files$/.test(url.pathname)) {
      const answer = await route.fetch(), list = await answer.json()
      return route.fulfill({ response: answer, json: list.map((f, i) => i === list.length - 1 ? { ...f, name: LONG } : f) })
    }
    if (page.pressed && /content/.test(url.pathname)) {
      if (content === 'refuse') return route.fulfill({ status: 403, json: { code: 'file_access_denied' } })
      await new Promise(resolve => { release = resolve })
    }
    return route.continue()
  })
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('[data-session-row]', { state: 'attached' })
  await page.goto(`${UI}/s/${ID}`)
  await press(page.locator('nav.tabs [data-view="files"]'))
  await page.waitForSelector('[data-file]')
  await page.waitForTimeout(500)
  if (await page.locator('[data-session-split]').getAttribute('data-pane') !== 'files') await press(page.locator('nav.tabs [data-view="files"]'))
  if (await page.locator('.files-pane.reading [data-files-back]').isVisible()) await press(page.locator('[data-files-back]'))
  const ids = await page.locator('[data-file]').evaluateAll(all => all.map(e => e.dataset.file))
  const names = await page.locator('[data-file] strong').allTextContents()
  const long = ids[names.indexOf(LONG)], other = names.findIndex(n => n !== LONG)

  // 1. Refused from the list.
  page.pressed = true
  await press(page.locator(`[data-file-download="${ids[other]}"]`))
  await page.waitForSelector('[data-files-download-error]')
  check((await page.locator('[data-files-download-error] span').textContent()).startsWith(names[other]) && await onTop('[data-files-download-error] span'), `${tag}: the refused download is told beside the list, by name`)
  await shot('refused')
  // 2. Sizes: list with the alert, a search, a question before deleting and an upload under way.
  await press(page.locator(`[data-file-delete="${ids[other]}"]`))
  await page.locator('[data-files-input]').setInputFiles({ name: 'new.txt', mimeType: 'text/plain', buffer: Buffer.from('x') })
  await page.waitForSelector('[data-files-clear]')
  check(!(await small()).length, `${tag}: list, question and upload buttons are at least ${least} px both ways ${JSON.stringify(await small())}`)
  await shot('sizes')
  await press(page.locator('[data-attachment-remove]').first())
  await press(page.locator('[data-file-delete-keep]'))
  await press(page.locator('[data-files-download-error-close]'))
  // 3. A presented file with a long name, its download pending.
  page.pressed = false
  await present(long)
  await page.waitForFunction(id => document.querySelector('[data-files-dismiss]') && document.querySelector(`[data-file="${id}"]`)?.classList.contains('active'), long, { timeout: 20000 })
  const boxes = () => page.evaluate(() => ['.toolbar-title', '[data-files-download]', '[data-files-dismiss]'].map(s => { const r = document.querySelector(s).getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round) }))
  const before = await boxes()
  await shot('presented')
  page.pressed = true; content = 'wait'
  await press(page.locator('[data-files-download]'))
  await page.waitForTimeout(250)
  const after = await boxes()
  check(JSON.stringify(before) === JSON.stringify(after) && after[0][2] >= 100 && !(await small()).length, `${tag}: a pending download moves nothing, the name has ${after[0][2]} px ${JSON.stringify(await small())}`)
  await shot('pending')
  release?.(); page.pressed = false
  // 4. Searching while the agent presents something else.
  if (phone) await press(page.locator('[data-files-back]'))
  const word = names[other].split(/[\s.-]/)[0]
  await page.locator('[data-files-search]').fill(word)
  check(!(await small()).length, `${tag}: Clear search is large enough`)
  if (phone) {
    await present(ids[other]); await page.waitForFunction(() => document.querySelector('.files-pane.reading'), null, { timeout: 20000 })
    await press(page.locator('[data-files-back]'))
    await present(long); await page.waitForFunction(() => document.querySelector('.files-pane.reading'), null, { timeout: 20000 })
    await page.locator('[data-files-back]').focus()
    await page.keyboard.press('Enter')
    await page.waitForTimeout(150)
    check(await page.evaluate(() => document.activeElement?.hasAttribute('data-files-search')) && await page.locator('[data-files-search]').inputValue() === word, `${tag}: Back lands on the search, which is kept`)
  } else {
    check(await page.locator('[data-files-outside]').isVisible(), `${tag}: the open file is marked as outside the search`)
  }
  await shot('searching')
  await page.evaluate(id => import('/src/api.js').then(m => m.api.setFilePresentation(id, null)), ID)
  // 5. The Settings button.
  if (phone) { await page.locator('[data-phone-head] button').tap(); await page.waitForSelector('#app-sidebar[role="dialog"]') }
  await press(page.locator('[data-open-settings]'))
  await page.waitForTimeout(500)
  check(new URL(page.url()).pathname === '/settings/connections', `${tag}: Settings opens on Connections`)
  await shot('settings')
  await context.close()
}
await browser.close()
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exitCode = failed ? 1 : 0
