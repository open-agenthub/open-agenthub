import { createServer } from '../../frontend/node_modules/vite/dist/node/index.js'
import vue from '../../frontend/node_modules/@vitejs/plugin-vue/dist/index.mjs'
import { chromium } from '../../browser-runtime/node_modules/playwright-core/index.mjs'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const root = fileURLToPath(new URL('../../frontend', import.meta.url))
const out = process.argv[2]
const data = {
  '/config': { gitEnabled: true, mcpEnabled: true },
  '/admin/access': { isAdmin: true },
  '/admin/roles': { users: [], valuesAdmins: [] }, '/admin/overview': { license: { valid: true, plan: 'granted' }, users: [], seats: { used: 0, included: 5 } },
  '/agents/allowed': { agents: ['Claude'] }, '/credentials': {}, '/session-defaults': {}
}
const server = await createServer({ root, configFile: false, plugins: [vue(), {
  name: 'local-settings',
  configureServer(vite) {
    vite.middlewares.use('/api', (req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(data[req.url.split('?')[0]] ?? []))
    })
  }
}], server: { host: process.env.HOST || '127.0.0.1', port: 5173, strictPort: true } })
await server.listen()
if (!out) {
  await new Promise(resolve => process.once('SIGTERM', resolve))
  await server.close()
} else {
  await mkdir(out, { recursive: true })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
  const failures = []
  try {
    for (const width of [390, 1440]) for (const colorScheme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 }, colorScheme, hasTouch: width === 390 })
      page.on('pageerror', e => failures.push(e.message))
      page.setDefaultTimeout(9000)
      await page.goto('http://127.0.0.1:5173/settings/profile')
      await page.locator('[data-settings-tab=license]').waitFor({ state: 'attached' })
      await page.evaluate(() => document.fonts.ready)
      const keys = await page.locator('[data-settings-tab]').evaluateAll(tabs => tabs.map(tab => tab.dataset.settingsTab))
      assert.ok(keys.includes('secrets') && keys.length >= 19)
      for (const key of keys) {
        if (width === 390) await page.selectOption('[data-settings-select]', key)
        else await page.locator('[data-settings-tab="' + key + '"]').click()
        await page.waitForLoadState('networkidle')
        const metrics = await page.locator('.settings-page > .body').evaluate(body => {
          const pane = body.querySelector('.embed-inner') || body.firstElementChild
          const box = pane.getBoundingClientRect()
          const { paddingLeft, paddingRight, paddingTop } = getComputedStyle(pane)
          const header = pane.querySelector('h1,h2,h3') || pane.firstElementChild
          const heading = header.getBoundingClientRect()
          return [pane.className, parseFloat(paddingLeft), parseFloat(paddingRight), parseFloat(paddingTop),
            Math.round(heading.left - box.left), Math.round(heading.top - box.top), pane.scrollWidth - pane.clientWidth,
            header.innerText.slice(0, 35), getComputedStyle(header).fontSize, header.tagName]
        })
        console.log(width, colorScheme, key, JSON.stringify(metrics))
        if (key === 'secrets') {
          const add = page.locator('[data-secret-add]')
          await add.focus()
          await page.keyboard.press('Shift+Tab')
          await page.keyboard.press('Tab')
          const button = await add.boundingBox()
          const min = width === 390 ? 44 : 24
          console.log('Add secret', width, button, await add.evaluate(el => getComputedStyle(el).outline))
          if (button.height < min || button.width < min || button.y + button.height > page.viewportSize().height ||
            !await add.evaluate(el => el.matches(':focus') && getComputedStyle(el).outlineStyle !== 'none')) failures.push('Add secret target or focus')
        }
        if (metrics[5] !== 26 || metrics[8] !== '22px') failures.push(width + ' ' + key + ' heading ' + metrics[5] + 'px from top, ' + metrics[8])
        if (metrics.slice(1, 4).join() !== '24,24,26' || metrics[4] < 24 || metrics[6] > 0) failures.push(width + ' ' + key)
        await page.screenshot({ path: out + '/' + width + '-' + colorScheme + '-' + key + '.png' })
      }
      await page.close()
    }
  } finally { await browser.close(); await server.close() }
  assert.deepEqual(failures, [])
}
