import { createServer } from '../../frontend/node_modules/vite/dist/node/index.js'
import vue from '../../frontend/node_modules/@vitejs/plugin-vue/dist/index.mjs'
import { chromium } from '../../browser-runtime/node_modules/playwright-core/index.mjs'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const root = fileURLToPath(new URL('../../frontend', import.meta.url))
const out = process.argv[2]
const before = process.argv.includes('--before')
const session = { id: 'report', title: 'Review the report', phase: 'Paused', agent: 'OpenClaw', mode: 'Autonomous', canResume:true, canConvertToInteractive:true,
  accessRole: 'Owner', createdAt: new Date().toISOString(), uiMode: 'terminal', browser: { phase: 'Stopped' } }
const data = {
  '/config': { authority: '', version: 'local' }, '/credentials': {}, '/sessions': [session],
  '/sessions/report': session
}
const server = await createServer({ root, configFile: false, plugins: [vue(), {
  name: 'local-conversion',
  async load(id) {
    if (before && ['lib/conversion.js', 'components/ConvertSessionCard.vue', 'style.css'].some(f=>id.endsWith('/'+f)))
      return (await import('node:child_process')).execFileSync('git',['show','2b0ad43f:frontend/'+id.slice(root.length+1)],{encoding:'utf8'})
  },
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
      const hint = page.locator('[data-convert-hint]:visible').first()
      await hint.waitFor()
      assert.match(await hint.textContent(), before ? /new conversation/ : /keeps the conversation/)
      for (const selector of ['[data-convert-workspace]','[data-convert-terminal]']) {
        const bounds=await page.locator(selector+':visible').first().boundingBox()
        assert.ok(bounds.y+ bounds.height <= page.viewportSize().height)
        console.log(selector, bounds); if(!before) assert.ok(bounds.height >= (width === 390 ? 44 : 24))
      }
      await shot(before?'before':'after')
      assert.deepEqual(errors, [])
      await page.close()
      console.log(width, colorScheme, 'passed')
    }
  } finally { await browser.close(); await server.close() }
}
