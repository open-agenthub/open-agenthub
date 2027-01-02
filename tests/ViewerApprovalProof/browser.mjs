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
    const session = { id: 'proof', title: 'Run reports', phase: 'Running', mode: 'Interactive',
      uiMode: 'terminal', agent: 'Codex', accessRole: 'Viewer', sharedBy: 'alice', canWrite: false, canManage: false }
    if (!before) session.approvalPending = true
    let permissions = 0
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/permissions')) permissions++
      return route.fulfill({ json: {
        '/api/config': { authority: '' }, '/api/sessions/shared': [session], '/api/sessions/proof': session,
        '/api/sessions/proof/conversation': { entries: [], source: 'native', length: 0 },
        '/api/credentials': {}, '/api/agents/allowed': { agents: ['Codex'] }
      }[path] || [] })
    })
    await page.routeWebSocket('**/ws/**', ws => ws.onMessage(() =>
      ws.send(JSON.stringify({ type: 'agenthub', subtype: 'activity', state: 'working', source: 'hooks' }))))
    await page.goto((process.env.ORIGIN || 'http://127.0.0.1:5173') + '/s/proof')
    const status = page.locator('[data-watching]')
    await status.waitFor()
    if (!before) await page.getByText('Read-only · Waiting for the owner to approve a tool', { exact: true }).waitFor()
    await page.evaluate(() => document.fonts.ready)
    assert.equal(permissions, 0)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    await shot(before ? 'before' : 'after')
    console.log(width, theme, await status.innerText())
    await page.close()
  }
} finally { await browser.close() }
