import { createServer } from '../../frontend/node_modules/vite/dist/node/index.js'
import vue from '../../frontend/node_modules/@vitejs/plugin-vue/dist/index.mjs'
import { chromium } from '../../browser-runtime/node_modules/playwright-core/index.mjs'
import { mkdir } from 'node:fs/promises'
import assert from 'node:assert/strict'

const out = process.argv[2]
await mkdir(out, { recursive: true })
const server = await createServer({ configFile: false, root: 'frontend', plugins: [vue()],
  server: { host: '127.0.0.1', port: 5173, strictPort: true } })
await server.listen()
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
const overview = '/api/admin/overview'
const pages = { users: overview, billing: overview, license: overview,
  'org-mcp': '/api/admin/mcp-servers', limits: '/api/ee/admin/limits', groups: '/api/ee/library/settings' }
const failures = []
try {
  for (const width of [390, 1440]) for (const colorScheme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 }, colorScheme, hasTouch: width === 390 })
    page.setDefaultTimeout(5000)
    page.on('pageerror', e => failures.push(e.message))
    for (const [tab, endpoint] of Object.entries(pages)) {
      let offline = true, refused = 0
      await page.route('**/api/**', route => {
        const path = new URL(route.request().url()).pathname
        if (path === endpoint && offline) {
          refused++
          return route.fulfill({ status: 503, json: { message: 'Unavailable' } })
        }
        return route.fulfill({ json: ({
          '/api/admin/access': { isAdmin: true }, '/api/config': { mcpEnabled: true },
          '/api/admin/roles': { users: [], valuesAdmins: [] },
          [overview]: { license: { present: true, valid: true, plan: 'subscription' }, users: [], seats: { used: 0, included: 5 } }
        })[path] ?? [] })
      })
      await page.goto('http://127.0.0.1:5173/settings/' + tab, { waitUntil: 'networkidle' })
      assert.ok(refused, tab)
      const capture = state => page.screenshot({ path: out + '/' + [tab, width, colorScheme, state].join('-') + '.png' })
      await capture('initial')
      if (endpoint === overview && !process.argv.includes('--before')) {
        const retry = page.getByRole('button', { name: 'Try again' })
        await retry.focus()
        const box = await retry.boundingBox()
        assert.ok(box.height >= (width === 390 ? 44 : 24) && box.y + box.height <= page.viewportSize().height)
        assert.ok(await retry.evaluate(el => getComputedStyle(el).outlineStyle !== 'none'))
        const firstAlert = await page.locator('.admin-page [role=alert]').elementHandle()
        await retry.press('Enter')
        await page.waitForFunction(old => !old.isConnected, firstAlert)
        await page.locator('.admin-page [role=alert]').waitFor()
        assert.ok(await retry.evaluate(el => el === document.activeElement))
        offline = false
        await retry.press('Enter')
        await page.locator('.admin-page section.card').first().waitFor()
        assert.ok(await page.locator('.admin-page .pane-head').evaluate(el => el === document.activeElement))
        if (tab === 'license') {
          offline = true
          await page.click('[data-refresh-report]')
          await retry.waitFor()
          assert.ok(await retry.evaluate(el => el.getBoundingClientRect().top >= 0))
          assert.ok(await page.locator('[data-report-health]').isVisible())
          await capture('refresh')
        }
      }
      console.log(width, colorScheme, tab, refused)
      await page.unrouteAll({ behavior: 'wait' })
    }
    await page.close()
  }
} finally { await browser.close(); await server.close() }
assert.deepEqual(failures, [])
