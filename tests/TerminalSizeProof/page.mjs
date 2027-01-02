import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright-core')
const browser = await chromium.launch()
try {
  for (const width of [390, 360, 1440]) for (const theme of ['light', 'dark']) {
    const phone = width < 500
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : phone ? 740 : 900 },
      hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    await page.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
    const session = { id: 'proof', title: 'Review the report', phase: 'Running', mode: 'Interactive',
      modelName: 'opus', uiMode: 'terminal', agent: 'Claude', canWrite: true, canManage: true }
    const sizes = []
    await page.route('**/api/**', route => route.fulfill({ json: {
      '/api/config': { authority: '' }, '/api/sessions': [session], '/api/sessions/proof': session,
      '/api/sessions/proof/conversation': { entries: [], source: 'native', length: 0 },
      '/api/credentials': {}, '/api/agents/allowed': { agents: ['Claude'] }
    }[new URL(route.request().url()).pathname] || [] }))
    await page.routeWebSocket('**/ws/**', ws => ws.onMessage(data => {
      const frame = JSON.parse(data)
      if (frame.type === 'resize' || frame.type === 'terminal-hidden') sizes.push(frame)
      if (frame.type === 'subscribe') ws.send(JSON.stringify({
        type: 'agenthub', subtype: 'activity', state: 'idle', source: 'hooks', ready: true
      }))
    }))
    await page.goto(process.env.ORIGIN + '/s/proof')
    const toggle = page.locator('[data-view=terminal]:visible').first()
    await toggle.waitFor()
    await page.waitForTimeout(500)
    const { height } = page.viewportSize()
    const view = async name => {
      await page.locator('[data-view=' + name + ']:visible').first().click()
      await page.waitForTimeout(500)
    }
    const resize = async height => {
      await page.setViewportSize({ width, height })
      await page.waitForTimeout(500)
    }
    const workspace = { type: 'resize', cols: 80, rows: 24, workspace: true }
    assert.deepEqual(sizes, [])
    await view('terminal')
    const full = sizes.at(-1)
    assert.ok(!full.workspace)
    if (!phone) {
      // Headless tabs stay visible. Exercise the same DOM event with a five-second absence.
      const hidden = value => page.evaluate(hidden => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
        document.dispatchEvent(new Event('visibilitychange'))
      }, value)
      await hidden(true)
      await page.waitForTimeout(5000)
      assert.deepEqual(sizes.at(-1), { type: 'terminal-hidden' })
      await hidden(false)
      await page.waitForTimeout(500)
      assert.deepEqual(sizes.at(-1), full)
    }
    if (phone) {
      await page.locator('.xterm-helper-textarea').first().focus()
      await resize(height - 320)
      assert.ok(sizes.at(-1).rows < full.rows)
      await resize(height)
      assert.deepEqual(sizes.at(-1), full)
      await resize(height - 320)
    }
    await view('chat')
    await resize(height)
    assert.deepEqual(sizes.at(-1), phone ? workspace : { type: 'terminal-hidden' })
    await view('terminal')
    assert.deepEqual(sizes.at(-1), full)
    console.log(width, theme, sizes.map(s => s.cols ? s.cols + 'x' + s.rows : s.type))
    await page.close()
  }
} finally { await browser.close() }
