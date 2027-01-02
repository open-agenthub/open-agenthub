import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright-core')
const browser = await chromium.launch()
const before = process.argv.includes('--before')
const session = { id: 'proof', title: 'Reports', phase: 'Running', mode: 'Interactive',
  uiMode: 'terminal', agent: 'Codex', accessRole: 'Owner' }
const entries = [{ role: 'user', text: 'Keep the final report and remove the drafts.' },
  { role: 'assistant', text: 'The final report is in Files.' }]
const rows = [{ batch: 'first', at: new Date().toISOString(), ids: ['a', 'b'], names: ['draft.txt', 'notes.txt'] },
  { batch: 'previous', at: new Date(Date.now() - 3600000).toISOString(), ids: Array.from({ length: 12 }, (_, i) => String(i)),
    names: ['<b>notes</b>.txt', ...Array.from({ length: 9 }, (_, i) => 'report-' + i + '.txt')] }]
try {
  for (const width of [390, 1440]) for (const theme of ['light', 'dark']) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 },
      hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    await page.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
    const shot = name => page.screenshot({ path: process.env.OUT + '/' + [name, width, theme].join('-') + '.png' })
    await page.routeWebSocket('**/ws/**', () => {})
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname
      const json = {
        '/api/config': { authority: '' }, '/api/sessions': [session], '/api/agents/allowed': { agents: ['Codex'] },
        '/api/credentials': {}, '/api/sessions/proof/conversation': { entries, source: 'native', offset: 0, length: 2, nextOffset: 2 },
        '/api/sessions/proof/files': [{ id: 'kept', name: 'final.txt', size: 12, mimeType: 'text/plain', state: 'Ready' }],
        '/api/sessions/proof/files/deletions': rows, '/api/sessions/proof/files/presentation': { revision: 0, fileId: null }
      }[path] || []
      return route.fulfill({ json })
    })
    await page.goto('http://127.0.0.1:5173/s/proof')
    await page.locator('[data-workspace-role=assistant]').first().waitFor()
    const history = page.locator('.chat-side .deletion-lines')
    if (!before) await history.waitFor()
    await shot(before ? 'before' : 'after')
    if (!before) {
      await history.locator('summary').press('Enter')
      assert.match(await history.innerText(), /and 2 more/)
      assert.equal(await history.locator('b').count(), 0)
      assert.ok(await history.evaluate(e => e.scrollWidth <= e.clientWidth))
    }
    await page.close()
  }
} finally { await browser.close() }
