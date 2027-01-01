import { createServer } from '../../frontend/node_modules/vite/dist/node/index.js'
import vue from '../../frontend/node_modules/@vitejs/plugin-vue/dist/index.mjs'
import { chromium } from '../../browser-runtime/node_modules/playwright-core/index.mjs'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const root = fileURLToPath(new URL('../../frontend', import.meta.url))
const out = process.argv[2]
const before = process.argv.includes('--before')
const session = { id: 'report', title: 'Review the report', phase: 'Paused', agent: 'Codex', mode: 'Interactive',
  accessRole: 'Owner', createdAt: new Date().toISOString(), uiMode: 'terminal', browser: { phase: 'Stopped' } }
const data = {
  '/config': { authority: '', version: 'local' }, '/credentials': {}, '/sessions': [session],
  '/sessions/report': session, '/sessions/report/control-history': [{ id: 'one', operation: 'pause',
    actor: 'Session coordinator', at: '2027-01-01T10:00:00Z', outcome: 'paused', reason: 'Waiting for updated figures.' }]
}
const server = await createServer({ root, configFile: false, plugins: [vue(), {
  name: 'local-controls',
  configureServer(vite) {
    vite.middlewares.use('/api', (req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(data[req.url.split('?')[0]] ?? []))
    })
  }
}], server: { host: process.env.HOST || '127.0.0.1', port: 5173, strictPort: true } })
await server.listen()
if (!out) console.log('Local fixture listening on 5173')
else {
  await mkdir(out, { recursive: true })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
  try {
    for (const width of [390, 1440]) for (const colorScheme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 }, colorScheme, hasTouch: width === 390 })
      const errors = []
      page.on('pageerror', e => errors.push(e.message))
      page.setDefaultTimeout(7500)
      await page.goto('http://127.0.0.1:5173/s/report')
      const shot = async name => {
        await page.evaluate(() => document.fonts.ready)
        await page.screenshot({path: out + '/' + name + '-' + width + '-' + colorScheme + '.png'})
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      }
      const menu = page.locator('[data-session-menu-toggle]:visible').last()
      await menu.click()
      if (!before) await page.getByText('Waiting for updated figures.', { exact: false }).first().waitFor()
      await shot('history')
      await page.keyboard.press('Escape')
      await page.evaluate(async () => {
        const { createApp } = await import(performance.getEntriesByType('resource').find(e => e.name.includes('/deps/vue.js?')).name)
        const { default: Dialog } = await import('/src/components/ProjectSettingsDialog.vue')
        createApp(Dialog, { project: { id: 'reports', name: 'Reports', secretIds: [], mcpServers: [] } })
          .mount(document.body.appendChild(document.createElement('div')))
      })
      const save = page.locator('[data-project-secrets-save]')
      await save.waitFor(); await page.waitForFunction(() => !document.querySelector('[data-project-secrets-save]').disabled)
      if (!before) {
        const setting = page.locator('[data-project-agent-controls]')
        assert.ok(await setting.isChecked())
        await setting.focus()
        await page.keyboard.press('Space')
        assert.ok(!await setting.isChecked())
        const box = await setting.locator('..').boundingBox()
        assert.ok(box.height >= (width === 390 ? 44 : 24))
      }
      const bounds = await save.boundingBox()
      console.log('save',bounds); if (!before) assert.ok(bounds.y + bounds.height <= page.viewportSize().height)
      await shot('project')
      assert.deepEqual(errors, [])
      await page.close()
      console.log(width, colorScheme, 'passed')
    }
  } finally { await browser.close(); await server.close() }
}
