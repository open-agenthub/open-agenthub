import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright-core')
const browser = await chromium.launch()
const before = process.argv.includes('--before')
const session = { id: 'proof', title: 'Reports', phase: 'Running', mode: 'Interactive',
  uiMode: 'terminal', agent: 'Codex', accessRole: 'Owner' }
const entries = [{ role: 'user', text: 'Keep the final report and remove the drafts.' },
  { role: 'assistant', text: 'The final report is in Files.' }]
try {
  for (const width of [390, 1440]) for (const theme of ['light', 'dark']) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 },
      hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    await page.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
    const shot = name => page.screenshot({ path: process.env.OUT + '/' + [name, width, theme].join('-') + '.png' })
    await page.addInitScript(() => localStorage.setItem('files-pane:' + JSON.stringify(['user:dev', 'proof']), 'open'))
    const removed = []
    const files = Array.from({ length: 180 }, (_, i) => ({ id: 'f' + i, name: 'Report ' + (i + 1) + '.txt',
      state: 'Ready', size: 12, mimeType: 'text/plain' }))
    await page.routeWebSocket('**/ws/**', () => {})
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname
      if (route.request().method() === 'DELETE') {
        removed.push(path.split('/').pop())
        return route.fulfill({ status: 204 })
      }
      const listed = files.filter(f => !removed.includes(f.id))
      const json = {
        '/api/config': { authority: '' }, '/api/sessions': [session], '/api/agents/allowed': { agents: ['Codex'] },
        '/api/credentials': {}, '/api/sessions/proof/conversation': { entries, source: 'native', offset: 0, length: 2, nextOffset: 2 },
        '/api/sessions/proof/files': route.request().url().includes('includeUsage') ?
          { files: listed, count: listed.length, limit: 200 } : listed,
        '/api/sessions/proof/files/capabilities': { uploadAvailable: true },
        '/api/sessions/proof/files/presentation': { revision: 0, fileId: null }
      }[path] || []
      return route.fulfill({ json })
    })
    await page.goto('http://127.0.0.1:5173/s/proof')
    await page.locator('[data-files-count]').waitFor()
    await shot(before ? 'before' : 'after')
    if (!before) {
      assert.equal(await page.locator('[data-files-count]').innerText(), '180 of 200 files')
      const select = page.locator('[data-select-files]')
      const checkSize = async locator => {
        const rect = await locator.boundingBox()
        const min = phone ? 44 : 24
        assert.ok(rect && rect.width >= min && rect.height >= min && rect.y + rect.height <= page.viewportSize().height)
      }
      await checkSize(select)
      assert.ok(await select.evaluate(el => el.closest('aside').scrollWidth <= el.closest('aside').clientWidth))
      await select.press('Enter')
      const toggle = page.locator('[data-select-shown]')
      await checkSize(toggle)
      await toggle.press('Enter')
      assert.equal(await page.locator('[data-file][aria-pressed=true]').count(), 180)
      await page.locator('[data-files-search]').fill('Report 180.')
      await toggle.press('Space')
      assert.equal(await page.locator('[data-delete-selected]').innerText(), 'Delete (179)')
      await page.locator('[data-files-search]').fill('')
      await toggle.press('Enter')
      await toggle.press('Enter')
      assert.equal(await page.locator('[data-file][aria-pressed=true]').count(), 0)
      const options = page.locator('[data-file]')
      const ids = await options.evaluateAll(items => items.slice(0, 2).map(item => item.dataset.file))
      for (const id of ids) await page.locator('[data-file="' + id + '"]').press('Space')
      await checkSize(page.locator('[data-delete-selected]'))
      await shot('selected')
      await page.locator('[data-delete-selected]').press('Enter')
      assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Keep')
      await page.keyboard.press('Escape')
      assert.ok(await page.locator('[data-delete-selected]').evaluate(el => el === document.activeElement))
      assert.equal(removed.length, 0)
      await page.keyboard.press('Enter')
      await checkSize(page.locator('[data-confirm-selected]'))
      await shot('confirm')
      await page.locator('[data-confirm-selected]').press('Enter')
      await select.waitFor()
      assert.deepEqual(removed, ids)
      assert.ok(await select.evaluate(el => el === document.activeElement))
    }
    await page.close()
  }
} finally { await browser.close() }
