// See README.md.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const { CHROME, PLAYWRIGHT_FROM, OUT, UI = 'http://127.0.0.1:5173', NAME = 'toast' } = process.env
const { chromium } = createRequire(PLAYWRIGHT_FROM)('playwright-core')
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
const answers = { '/api/config': {}, '/api/agents/allowed': { agents: ['Claude'] }, '/api/credentials': {}, '/api/session-defaults': {}, '/api/needs-you': { decisions: [], approvals: [] }, '/api/admin/access': { isAdmin: false } }
const TEXTS = ['Saved.', 'The server cannot be reached. Check your connection; the page keeps trying, and this sentence needs more than one line on a phone.', 'Done.']
let checks = 0, failed = 0
const check = (name, ok, seen) => { checks++; if (!ok) failed++; console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok || seen === undefined ? '' : ' ' + JSON.stringify(seen))) }
try {
  for (const [width, least] of [[390, 44], [1440, 24]]) for (const colorScheme of ['light', 'dark']) for (const count of [1, 3]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, colorScheme, hasTouch: width === 390, isMobile: width === 390 })
    await page.route('**/api/**', route => route.fulfill({ json: answers[new URL(route.request().url()).pathname] || [] }))
    await page.goto(UI + '/sessions')
    await page.locator('[data-toast-host]').waitFor({ state: 'attached' })
    await page.evaluate(async texts => { const { notify } = await import('/src/lib/toasts.js'); texts.forEach((text, i) => notify({ text, kind: ['ok', 'error', 'info'][i], sticky: true })) }, TEXTS.slice(0, count))
    await page.locator('[data-toast]').nth(count - 1).waitFor()
    await page.screenshot({ path: `${OUT}/${NAME}-${width}-${colorScheme}-${count}.png` })
    const seen = await page.evaluate(least => [...document.querySelectorAll('[data-toast]')].map(toast => {
      const button = toast.querySelector('[data-toast-close]'), box = button.getBoundingClientRect(), text = toast.querySelector('.toast-text').getBoundingClientRect()
      const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 }, half = least / 2 - 0.5
      let missed = 0
      for (let dx = -half; dx <= half; dx += 1) for (let dy = -half; dy <= half; dy += 1)
        // With a mouse the button itself is hit, and its corners are round: there its full width and height count.
        if ((least === 44 || Math.abs(dx) < 1 || Math.abs(dy) < 1) && document.elementFromPoint(middle.x + dx, middle.y + dy) !== button) missed++
      const outer = toast.getBoundingClientRect(), strays = []
      for (let x = outer.left; x < outer.right; x += 2) for (let y = outer.top - 7; y < outer.bottom + 7; y += 1) {
        const hit = document.elementFromPoint(x, y)?.closest('[data-toast-close]')
        if (hit && (hit !== button || y < outer.top || y >= outer.bottom)) strays.push([x, y])
      }
      return { look: [box.width, box.height], missed, strays: strays.length, text: document.elementFromPoint(text.right - 1, text.top + 4)?.className }
    }), least)
    const at = `${width} ${colorScheme}, ${count} message(s): `
    check(at + (least === 44 ? 'the whole 44 x 44 px belongs to the button' : 'its full 24 px of width and height can be hit'), seen.every(s => s.missed === 0), seen)
    check(at + 'it looks as before, 24 x 24 px', seen.every(s => s.look.every(side => side === 24)), seen)
    check(at + 'nothing outside its own message, and the text up to its edge stays text', seen.every(s => !s.strays && s.text === 'toast-text'), seen)
    if (count === 3) {
      const box = await page.locator('[data-toast-close]').nth(1).boundingBox(), corner = least === 44 ? 21 : 9
      const point = [box.x + box.width / 2 - corner, box.y + box.height / 2 + corner]
      await (width === 390 ? page.touchscreen.tap(...point) : page.mouse.click(...point))
      await page.waitForTimeout(200)
      const left = await page.locator('.toast-text').allInnerTexts()
      check(at + 'pressed near its corner, exactly the middle one closes', JSON.stringify(left) === JSON.stringify([TEXTS[0], TEXTS[2]]), left)
    }
    await page.close()
  }
} finally { await browser.close() }
console.log(`${checks - failed} of ${checks}`)
assert.equal(failed, 0)
