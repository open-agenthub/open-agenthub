import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright-core')
const browser = await chromium.launch()
try {
  for (const width of [390, 1440]) for (const theme of ['light', 'dark']) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 },
      hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    await page.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
    const models = [{ id: 'opus', label: 'Opus', capabilities: { reasoningEfforts: ['low', 'high', 'max'] } }]
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname
      return route.fulfill({ json: {
        '/api/config': { authority: '' }, '/api/credentials': { claudeSubscription: true, anthropicApiKey: true },
        '/api/agents/allowed': { agents: ['Claude'] },
        '/api/model-catalog': { freshness: 'fresh', fetchedAt: new Date().toISOString(), catalog: { state: 'ok', models } }
      }[path] || [] })
    })
    await page.goto(process.env.ORIGIN)
    await page.locator('button[data-new-task]:visible, [data-phone-new]:visible').first().click()
    await page.locator('[data-model-option="opus"]').click()
    const field = page.locator('[data-start-effort]')
    await field.focus()
    await field.press('End')
    assert.equal(await field.inputValue(), 'max')
    assert.ok(await field.evaluate(node => node === document.activeElement))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const rect = await field.boundingBox()
    assert.ok(rect.height >= (phone ? 44 : 24), JSON.stringify(rect))
    await page.screenshot({ path: process.env.OUT + '/start-' + width + '-' + theme + '.png' })
    await page.locator('[data-model-input]').fill('')
    assert.equal(await field.count(), 0)
    await page.locator('[data-model-option="opus"]').click()
    assert.equal(await field.inputValue(), '')
    await page.close()
    console.log(width, theme, rect.height)
  }
} finally { await browser.close() }
