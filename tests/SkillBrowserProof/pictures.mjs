// See README.md. Pictures and checks of both variants, one Chromium, one page at a time.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const [out, only] = process.argv.slice(2)
if (!out || !process.env.CHROMIUM || !process.env.PLAYWRIGHT) { console.error('usage: CHROMIUM=… PLAYWRIGHT=<folder with node_modules> node pictures.mjs <output folder> [a|b]'); process.exit(2) }
const { chromium } = createRequire(path.join(path.resolve(process.env.PLAYWRIGHT), 'x.js'))('playwright-core')
const here = fileURLToPath(new URL('.', import.meta.url)), frontend = path.join(here, '../../frontend')
fs.mkdirSync(out, { recursive: true })
const states = process.env.STATES?.split(',')
const session = { id: 's1', title: 'Two invoices for order 10482', owner: 'demo', mode: 'Interactive', uiMode: 'workspace', phase: 'Running', agent: 'Claude', authMode: 'Subscription', projectId: 'shop', repos: [], createdAt: '2027-01-01T08:00:00Z', canResume: false, browser: { state: 'Stopped', phase: 'Stopped' }, mcpServerIds: [], allowedTools: [], secretGrants: [], secretIds: [], effectiveSecrets: [] }
const file = (id, name, size, mimeType) => ({ id, name, size, mimeType, state: 'Ready', createdAt: session.createdAt })
const answers = {
  '/api/config': { authority: '', authMode: 'standIn', version: '0.0.0' }, '/api/agents/allowed': { agents: ['Claude'] }, '/api/sessions': [session], '/api/sessions/s1': session, '/api/projects': [{ id: 'shop', name: 'Web shop', sortOrder: 0 }],
  '/api/sessions/s1/files': [file('f1', 'invoices-of-order-10482.md', 2300, 'text/markdown'), file('f2', 'letter-to-the-customer.pdf', 48200, 'application/pdf')], '/api/sessions/s1/files/capabilities': {}, '/api/admin/access': { isAdmin: false, adminDesignated: true }, '/api/needs-you': { decisions: [], approvals: [] }
}
const hub = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x'); req.resume()
  res.setHeader('content-type', 'application/json')
  const found = answers[pathname]
  if (pathname.endsWith('/content')) { res.setHeader('content-type', 'text/markdown'); return res.end('# Invoices of order 10482\n\nTwo invoices, two payments. The newer one was refunded.\n') }
  res.end(found ? JSON.stringify(found) : /(?:status|summary|settings|presentation|guide|limit)$/.test(pathname) ? '{}' : '[]')
})
await new Promise(ok => hub.listen(8080, '127.0.0.1', ok))
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
let failed = 0
const say = (ok, text) => { if (!ok) failed++; console.log((ok ? 'PASS ' : 'FAIL ') + text) }
const STATES = { a: ['overview', 'search', 'open', 'diff', 'empty', 'error'], b: ['overview', 'search', 'open', 'diff', 'empty', 'error', 'session', 'link'] }
for (const variant of ['a', 'b']) {
  if (only && only !== variant) continue
  const vite = spawn(process.execPath, [path.join(frontend, 'node_modules/vite/bin/vite.js'), '--config', path.join(here, 'vite.config.mjs')], { cwd: frontend, stdio: 'ignore', env: { ...process.env, VITE_SKILLS_VARIANT: variant, CACHE_DIR: path.join(path.resolve(out), '.vite-' + variant) } })
  for (let i = 0; i < 100; i++) { try { await fetch('http://127.0.0.1:5173/'); break } catch { await new Promise(ok => setTimeout(ok, 200)) } }
  for (const state of STATES[variant].filter(s => !states || states.includes(s))) for (const [width, height] of [[1440, 900], [390, 844]]) for (const colorScheme of ['light', 'dark']) {
    const name = `${variant}-${state}-${width}-${colorScheme}`
    const page = await browser.newPage({ viewport: { width, height }, colorScheme, hasTouch: width === 390, isMobile: width === 390 })
    page.setDefaultTimeout(15000)
    const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('dialog', d => { errors.push('dialog'); d.dismiss() })
    try {
      const inSession = variant === 'a' || state === 'link'
      await page.goto(`http://127.0.0.1:5173${inSession ? '/s/s1' : '/skills'}?state=${state}`)
      if (inSession) { const button = page.getByRole('button', { name: 'Files', exact: true }).first(); await button.waitFor(); await button.click() }
      await page.locator(state === 'link' ? '[data-session-skills]' : '[data-skill-browser]').waitFor()
      await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(400)
      await page.screenshot({ path: path.join(out, name + '.png') })
      const root = state === 'link' ? '[data-session-skills]' : '[data-skill-browser]'
      const need = width === 390 ? 44 : 24
      const seen = await page.evaluate(({ root, need }) => {
        const el = document.querySelector(root), box = el.getBoundingClientRect()
        const small = [...el.querySelectorAll('button, select, input, a')].filter(e => e.offsetParent).map(e => [e.textContent.trim().slice(0, 30), e.getBoundingClientRect()]).filter(([, r]) => r.width < need || r.height < need).map(([t, r]) => `${t} ${Math.round(r.width)}x${Math.round(r.height)}`)
        return { small, wide: document.documentElement.scrollWidth > innerWidth || el.scrollWidth > el.clientWidth + 1, out: box.right > innerWidth + 1, ran: window.__ran, image: !!el.querySelector('img'), rows: el.querySelectorAll('.skill-row').length }
      }, { root, need })
      say(!seen.small.length, `${name}: targets at least ${need} px ${seen.small.join(', ')}`)
      say(!seen.wide && !seen.out, `${name}: no sideways scrolling`)
      say(!errors.length, `${name}: no page errors ${errors.join(' | ')}`)
      if (state === 'open') say(!seen.ran && !seen.image, `${name}: text in a skill stays text`)
      if (state === 'overview') console.log(`     ${name}: ${seen.rows} rows drawn`)
    } catch (e) { await page.screenshot({ path: path.join(out, 'error-' + name + '.png') }).catch(() => {}); say(false, `${name}: ${String(e.message).split('\n')[0]}`) }
    await page.close()
  }
  vite.kill(); await new Promise(ok => vite.once('exit', ok))
}
await browser.close(); hub.close(); hub.closeAllConnections()
console.log(failed ? failed + ' failed' : 'ALL PASS'); process.exit(failed ? 1 : 0)
