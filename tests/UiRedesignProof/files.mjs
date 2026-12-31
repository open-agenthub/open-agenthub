// Search in the files list (#826) on the real backend: real uploads into SESSION, then finding, clearing
// and the layout at both widths and themes. Needs the object storage of storage.sh.
// Run: UI=… OUT=<dir> SESSION=<id without files> PLAYWRIGHT_FROM=… node files.mjs
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, OUT, SESSION } = process.env, b = await chromium.launch()
const NAMES = ['2026-march-report.pdf', 'april-report.pdf', 'supplier-list.txt', 'notes.txt', 'prices.md', 'booth.md', 'summary.md']
for (const [w, h, theme] of [[1440, 900, 'light'], [390, 844, 'light'], [1440, 900, 'dark'], [390, 844, 'dark']]) {
  const phone = w === 390
  const c = await b.newContext({ viewport: { width: w, height: h }, ignoreHTTPSErrors: true, colorScheme: theme, isMobile: phone, hasTouch: phone })
  await c.addInitScript(t => localStorage.setItem('agenthub.theme', t), theme)
  const p = await c.newPage(); p.on('pageerror', e => { console.log('PAGEERROR', String(e)) })
  await p.goto(UI); await p.getByRole('button', { name: 'Sign in' }).click(); await p.getByRole('link', { name: 'Sign in as alice' }).click()
  await p.waitForSelector('[data-session-row]', { state: 'attached' }); await p.goto(`${UI}/s/${SESSION}`)
  await p.locator('button:visible', { hasText: /^Files/ }).first().click()
  await p.waitForSelector('[data-files-pane]')
  if (w === 1440 && theme === 'light' && !(await p.locator('[data-file]').count())) {
    // The hub takes five files at a time.
    for (const part of [NAMES.slice(0, 4), NAMES.slice(4)]) { await p.setInputFiles('[data-files-input]', part.map(name => ({ name, mimeType: name.endsWith('txt') ? 'text/plain' : name.endsWith('md') ? 'text/markdown' : 'application/pdf', buffer: Buffer.from(name.endsWith('pdf') ? '%PDF-1.4\n%%EOF' : '# ' + name) }))); const want = part[0] === NAMES[0] ? 4 : 7; await p.waitForFunction(n => document.querySelectorAll('[data-file]').length >= n, want, { timeout: 30000 }) }
    await p.waitForFunction(n => document.querySelectorAll('[data-file]').length >= n, NAMES.length, { timeout: 20000 }).catch(async e => { await p.screenshot({ path: OUT + '/fail.png' }); throw e })
  }
  await p.waitForSelector('[data-file]')
  await p.screenshot({ path: `${OUT}/files-${w}-${theme}.png` })
  await p.fill('[data-files-search]', 'Report MARCH')
  assert.equal(await p.locator('[data-file]').count(), 1)
  assert.match(await p.innerText('[data-files-count]'), /^1 of \d+$/)
  await p.fill('[data-files-search]', 'report'); await p.screenshot({ path: `${OUT}/files-search-${w}-${theme}.png` })
  await p.fill('[data-files-search]', 'invoice'); assert.ok(await p.isVisible('[data-files-none]'))
  await p.press('[data-files-search]', 'Escape')
  assert.ok(await p.isVisible('[data-files-pane]'), 'Escape clears, the pane stays'); assert.ok(await p.locator('[data-file]').count() > 1)
  const box = await p.evaluate(() => ({ side: document.scrollingElement.scrollWidth - innerWidth, h: document.querySelector('[data-files-search]').getBoundingClientRect().height, rail: document.querySelector('.file-rail').scrollWidth - document.querySelector('.file-rail').clientWidth }))
  console.log(w, theme, JSON.stringify(box)); await c.close()
}
await b.close()
