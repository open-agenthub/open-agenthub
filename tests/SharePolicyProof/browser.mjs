import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright-core')
const browser = await chromium.launch()
const session = { id: 'proof', title: 'Reports', phase: 'Running', mode: 'Interactive', uiMode: 'terminal',
  agent: 'Codex', accessRole: 'Owner', mcpServerIds: ['a'], projectId: 'p',
  mcpConfigJson: JSON.stringify({ mcpServers: { notes: {} } }) }
const before = process.argv.includes('--before')
try {
  for (const width of [390, 1440]) for (const theme of ['light', 'dark']) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 },
      hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    await page.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
    const shot = name => page.screenshot({ path: process.env.OUT + '/' + [name, width, theme].join('-') + '.png' })
    const write = Promise.withResolvers()
    let policy = { blockedServers: ['old'], blockedTools: ['mcp__notes__write'] }
    await page.routeWebSocket('**/ws/**', () => {})
    await page.route('**/api/**', route => {
      const req = route.request()
      const path = new URL(req.url()).pathname
      if (path.endsWith('/mcp-policy')) {
        policy = req.postDataJSON()
        return write.promise.then(() => route.fulfill({ json: {} }))
      }
      const json = {
        '/api/config': { authority: '' }, '/api/sessions': [session], '/api/agents/allowed': { agents: ['Codex'] },
        '/api/credentials': {}, '/api/mcp-servers': [{ id: 'a', name: 'catalog' }],
        '/api/projects': [{ id: 'p', name: 'Team', mcpServers: [{ name: 'reports' }] }],
        '/api/ee/sessions/proof/shares': { users: [], links: [], mcpPolicy: policy }
      }[path] || []
      return route.fulfill({ json })
    })
    await page.goto('http://127.0.0.1:5173/s/proof')
    const opener = page.locator(phone ? '[data-session-bar] [data-session-menu-toggle]' : '[data-share-toggle]')
    await opener.press('Enter')
    if (phone) await page.locator('[data-menu-share]').press('Enter')
    const pop = page.locator('[data-share-pop]')
    await pop.locator('[data-blocked-tools]').waitFor()
    await shot(before ? 'before' : 'after')
    if (!before) {
      const field = pop.getByRole('combobox', { name: /Recipient/ })
      assert.ok(await field.evaluate(e => e.getBoundingClientRect().top > 0 && e.getBoundingClientRect().bottom < innerHeight))
      assert.ok(await pop.locator('[data-share-secrets-note]').isVisible())
      const box = name => pop.locator('input[type=checkbox][value="' + name + '"]')
      assert.ok(await box('old').isChecked())
      for (const server of ['notes', 'catalog', 'reports', 'agenthub_files']) {
        await box(server).press('Space')
        assert.ok(await box(server).isChecked())
      }
      assert.ok(await pop.locator('fieldset fieldset label').evaluateAll((rows, min) =>
        rows.length === 9 && rows.every(r => r.offsetHeight >= min && r.offsetWidth >= min), phone ? 44 : 24))
      await shot('policy')
      await pop.locator('[data-blocked-servers]').fill('extra')
      await field.fill('alex')
      const refreshed = page.waitForResponse(r => r.url().endsWith('/proof/shares'))
      await pop.getByRole('button', { name: 'Add', exact: true }).press('Enter')
      await refreshed
      assert.ok(await box('agenthub_files').isChecked())
      // A second window saved while the original form was open.
      policy = { blockedServers: ['old', 'elsewhere'], blockedTools: ['mcp__notes__write', 'mcp__other__read'] }
      await pop.getByRole('button', { name: 'Save MCP policy' }).press('Enter')
      await pop.getByText('Saving…', { exact: true }).waitFor()
      assert.ok(await box('agenthub_files').isDisabled())
      assert.ok(await pop.locator('[data-blocked-tools]').isDisabled())
      write.resolve()
      await box('extra').waitFor()
      assert.ok(await pop.getByRole('button', { name: 'Save MCP policy' }).evaluate(b => b === document.activeElement))
      assert.deepEqual(policy, { blockedServers: ['old', 'elsewhere', 'notes', 'catalog', 'reports', 'agenthub_files', 'extra'], blockedTools: ['mcp__notes__write', 'mcp__other__read'] })
      assert.ok(await pop.evaluate(e => e.scrollWidth <= e.clientWidth))
      await page.keyboard.press('Escape')
      await pop.waitFor({ state: 'hidden' })
      assert.ok(await opener.evaluate(e => document.activeElement === e))
    }
    await page.close()
  }
} finally { await browser.close() }
