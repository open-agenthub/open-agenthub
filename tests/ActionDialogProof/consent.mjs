import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright-core')
const browser = await chromium.launch()
const before = process.argv.includes('--before')
try {
  for (const width of [390, 1440]) for (const theme of ['light', 'dark']) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 },
      hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    await page.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
    const shot = name => page.screenshot({ path: process.env.OUT + '/' + [name, width, theme].join('-') + '.png' })
    const origin = process.env.ORIGIN || 'http://127.0.0.1:5173'
    let requests = 0
    await page.addInitScript(() => {
      window.starts = 0
      navigator.mediaDevices.getUserMedia = () => { window.starts++; return new Promise(() => {}) }
    })
    await page.routeWebSocket('**/ws/**', () => {})
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname
      if (path === '/api/git/connect/work') requests++
      return route.fulfill({ json: {
        '/api/config': { authority: '', gitEnabled: true, dictationMode: 'hub' },
        '/api/git/providers': [{ id: 'work', displayName: 'Work', type: 'forgejo' }],
        '/api/git/connect/work': { url: origin + '/done' },
        '/api/sessions': [{ id: 'proof', title: 'Reports', phase: 'Running', mode: 'Interactive',
          agent: 'Codex', accessRole: 'Owner', uiMode: 'terminal' }],
        '/api/credentials': {}, '/api/agents/allowed': { agents: ['Codex'] }
      }[path] || [] })
    })
    await page.goto(origin + '/settings/account')
    const connect = page.locator('.prov button.primary')
    await connect.waitFor()
    const dialog = page.locator('dialog[open]')
    const submit = dialog.locator('[type=submit]')
    const check = async () => {
      await dialog.waitFor()
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= innerHeight))
      assert.ok((await submit.boundingBox()).height >= (phone ? 44 : 24))
    }
    if (before) await shot('before')
    else {
      await connect.click()
      await check()
      await shot('after')
      assert.match(await dialog.innerText(), /unrestricted/)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(requests, 0)
      assert.ok(await connect.evaluate(el => el === document.activeElement))
      await page.keyboard.press('Enter')
      await submit.click()
      await page.waitForURL(origin + '/done')
      assert.equal(requests, 1)
      assert.equal(page.context().pages().length, 1)
    }
    await page.goto(origin + '/s/proof')
    await page.locator('.voice-input').first().waitFor()
    if (before) await shot('before-voice')
    else {
      const mic = page.locator('.voice-input').first()
      await mic.click()
      await check()
      await shot('after-voice')
      assert.match(await dialog.innerText(), /transcription service/)
      assert.equal(await page.evaluate(() => window.starts), 0)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await page.evaluate(() => window.starts), 0)
      assert.ok(await mic.evaluate(el => el === document.activeElement))
      await mic.click()
      await submit.press('Enter')
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await page.evaluate(() => window.starts), 1)
    }
    await page.close()
  }
} finally { await browser.close() }
