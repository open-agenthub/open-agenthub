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
    const writes = []
    await page.route('**/api/**', route => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      if (request.method() !== 'GET' && path.startsWith('/api/projects')) {
        writes.push(request.postDataJSON())
        if (writes.length === 1) return route.fulfill({ status: 409, body: 'Name already taken' })
        return route.fulfill({ json: {} })
      }
      return route.fulfill({ json: {
        '/api/config': { authority: '' }, '/api/projects': [{ id: 'p', name: 'Reports', color: '#112233' }],
        '/api/sessions': [{ id: 'proof', title: 'Run reports', phase: 'Running', projectId: 'p',
          mode: 'Interactive', uiMode: 'terminal', agent: 'Codex', accessRole: 'Owner' }],
        '/api/credentials': {}, '/api/agents/allowed': { agents: ['Codex'] }
      }[path] || [] })
    })
    await page.routeWebSocket('**/ws/**', () => {})
    page.on('pageerror', e => console.error(e.message))
    await page.goto('http://127.0.0.1:5173/s/proof')
    if (phone) await page.locator('[data-navigation-toggle]:visible').click()
    const menu = page.locator('[data-project-menu=p] .menu-btn')
    const action = async name => {
      if (!phone) await page.locator('[data-project-drop=p]').hover()
      await menu.click()
      await page.getByRole('button', { name, exact: true }).click()
    }
    await menu.waitFor({state:'attached'})
    if (before) {
      if (!phone) await page.locator('[data-project-drop=p]').hover()
      await menu.click()
      await shot('before')
    }
    else {
      const dialog = page.locator('dialog[open]')
      const key = name => page.keyboard.press(name)
      const focused = () => page.evaluate(() => document.activeElement.textContent)
      const row = page.locator('[data-session-row=proof]')
      if (phone) await row.locator('.act.del').click()
      else {
        await row.hover()
        await row.locator('.menu-btn').click()
        await row.locator('.menu-item.del').click()
      }
      await dialog.waitFor()
      assert.equal(await focused(), 'Keep')
      assert.match(await dialog.innerText(), /conversation and files/)
      await shot('session')
      await key('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await action('Color')
      await dialog.waitFor()
      await dialog.getByRole('button', { name: 'Green' }).click()
      await shot('after')
      assert.equal(await dialog.locator('[aria-pressed=true]').innerText().then(s => s.includes('Green')), true)
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= innerHeight))
      for (const rect of await dialog.locator('button').evaluateAll(bs => bs.map(b => b.getBoundingClientRect().toJSON())))
        assert.ok(Math.min(rect.height, rect.width) >= (phone ? 44 : 24))
      await key('Escape')
      await dialog.waitFor({state:'hidden'})
      assert.ok(await menu.evaluate(el => document.activeElement === el))
      await action('Rename')
      const input = dialog.locator('input')
      await input.fill('Reports 2')
      await input.press('Enter')
      await dialog.locator('[role=alert]').waitFor()
      assert.equal(await input.inputValue(), 'Reports 2')
      await dialog.locator('form').evaluate(el => { el.requestSubmit(); el.requestSubmit() })
      await dialog.waitFor({state:'hidden'})
      assert.equal(writes.length, 2)
      await action('Color')
      await dialog.getByRole('button', {name:'Clear'}).click()
      await dialog.locator('[type=submit]').click()
      await dialog.waitFor({state:'hidden'})
      assert.deepEqual(writes.at(-1), { clearColor: true })
      await action('Delete project')
      await dialog.waitFor()
      assert.equal(await focused(), 'Keep')
      await key('Enter')
      await dialog.waitFor({state:'hidden'})
      assert.equal(writes.length, 3)
      await page.locator('.new-project').click()
      await input.fill('New team')
      await key('Enter')
      await dialog.waitFor({state:'hidden'})
      assert.deepEqual(writes.at(-1), { name: 'New team', color: null })
    }
    await page.close()
  }
} finally { await browser.close() }
