// See README.md. The real frontend in Chromium against a stand-in hub: the form for an MCP server.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'

const [out, only] = process.argv.slice(2)
if (!out || !process.env.CHROMIUM || !process.env.PLAYWRIGHT) { console.error('usage: CHROMIUM=… PLAYWRIGHT=<folder with node_modules> node page.mjs <output folder> [case]'); process.exit(2) }
const { chromium } = createRequire(path.join(path.resolve(process.env.PLAYWRIGHT), 'x.js'))('playwright-core')
const frontend = path.resolve(process.env.FRONTEND || new URL('../../frontend', import.meta.url).pathname)
fs.mkdirSync(out, { recursive: true })

const answers = { '/api/config': { authority: '', authMode: 'insecureDev', version: '0.0.0' }, '/api/agents/allowed': { agents: ['Claude', 'Codex'] }, '/api/admin/access': { isAdmin: false }, '/api/mcp-servers': [] }
const asked = []
const hub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x'); let body = ''
  req.on('data', part => { body += part }); req.on('end', () => {
    asked.push([req.method, url.pathname, body])
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(answers[url.pathname] ?? (/(?:status|summary|settings)$/.test(url.pathname) ? {} : [])))
  })
})
await new Promise(ok => hub.listen(8080, '127.0.0.1', ok))
const vite = spawn(process.execPath, [path.join(frontend, 'node_modules/vite/bin/vite.js'), '--port', '5173', '--strictPort', '--host', '127.0.0.1'], { cwd: frontend, stdio: 'ignore' })
for (let i = 0; i < 100; i++) { try { await fetch('http://127.0.0.1:5173/'); break } catch { await new Promise(ok => setTimeout(ok, 200)) } }
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
let failed = 0
const say = (ok, text) => { if (!ok) failed++; console.log((ok ? 'PASS ' : 'FAIL ') + text) }

const README_ONE = 'Add this to your configuration:\n```json\n{\n  "mcpServers": {\n    "issues": {\n      "command": "npx",\n      "args": ["-y", "@example/issues-mcp"],\n      "env": { "ISSUES_URL": "https://issues.example.com", "ISSUES_TOKEN": "<your-token>" }\n    }\n  }\n}\n```'
const README_MANY = JSON.stringify({ inputs: [{ id: 'key' }], mcpServers: { issues: { command: 'npx', args: ['-y', '@example/issues-mcp'], env: { ISSUES_TOKEN: 'YOUR_KEY' } },
  docs: { type: 'http', url: 'https://docs.example.com/mcp', headers: { Authorization: 'Bearer ${DOCS_TOKEN}' } }, notes: { command: 'npx', args: ['-y', '@example/notes'], env: { KEY: '${input:key}' } } } }, null, 2)
const paste = async (page, text) => {
  await page.locator('[data-mcp-paste]').focus()
  await page.evaluate(value => { const box = document.querySelector('[data-mcp-paste]'); box.value = value; box.dispatchEvent(new Event('input', { bubbles: true })); box.dispatchEvent(new Event('paste', { bubbles: true })) }, text)
  await page.locator('[data-mcp-paste-read], [data-mcp-paste-error]').first().waitFor()
}
const CASES = { empty: async () => {}, 'paste-one': page => paste(page, README_ONE), 'paste-many': page => paste(page, README_MANY) }
for (const [key, go] of Object.entries(CASES)) {
  if (only && key !== only) continue
  for (const [width, height] of [[1440, 900], [390, 844]]) for (const colorScheme of ['light', 'dark']) {
    const name = `${key}-${width}-${colorScheme}`
    const page = await browser.newPage({ viewport: { width, height }, colorScheme, hasTouch: width === 390, isMobile: width === 390 })
    page.setDefaultTimeout(8000)
    try {
      const outside = []
      page.on('request', request => { if (!/^(?:http|ws):\/\/127\.0\.0\.1:|^(?:data|blob):/.test(request.url())) outside.push(request.url()) })
      await page.goto('http://127.0.0.1:5173/settings/mcp')
      await page.locator('[data-mcp-add]').click()
      const before = asked.length
      await go(page)
      await page.waitForTimeout(300)
      say(asked.slice(before).every(([method]) => method === 'GET') && !outside.length, name + ': nothing saved, nothing opened outside ' + outside.join(' '))
      const form = page.locator('[data-mcp-form]')
      const sizes = await form.evaluate(box => [...box.querySelectorAll('button, input:not([type=checkbox]), textarea')].filter(e => e.offsetParent).map(e => [e.textContent.trim().slice(0, 18) || e.getAttribute('aria-label') || e.id, Math.round(e.getBoundingClientRect().height)]).filter(([, h]) => h < (matchMedia('(pointer: coarse)').matches ? 44 : 24)))
      say(!sizes.length, `${name}: targets large enough ${JSON.stringify(sizes)}`)
      say(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ': no sideways scrolling')
      // The pane scrolls by itself, so the window is made as tall as the form.
      const tall = await form.evaluate(box => box.getBoundingClientRect().height)
      await page.setViewportSize({ width, height: Math.max(height, Math.ceil(tall) + 330) })
      await page.evaluate(() => document.activeElement?.blur())
      await page.waitForTimeout(150)
      await page.screenshot({ path: path.join(out, name + '.png') })
    } catch (error) { await page.screenshot({ path: path.join(out, 'error-' + name + '.png') }).catch(() => {}); say(false, name + ': ' + String(error.message).split('\n')[0]) }
    await page.close()
  }
}
await browser.close(); vite.kill(); hub.close(); hub.closeAllConnections()
console.log(failed ? failed + ' failed' : 'ALL PASS'); process.exit(failed ? 1 : 0)
