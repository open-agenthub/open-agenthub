// See README.md. Pictures of the design against a stand-in hub; every token and name is made up.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const [out, only] = process.argv.slice(2)
if (!out || !process.env.CHROMIUM || !process.env.PLAYWRIGHT) { console.error('usage: CHROMIUM=… PLAYWRIGHT=<folder with node_modules> node page.mjs <output folder> [case]'); process.exit(2) }
const { chromium } = createRequire(path.join(path.resolve(process.env.PLAYWRIGHT), 'x.js'))('playwright-core')
const here = fileURLToPath(new URL('.', import.meta.url)), frontend = path.join(here, '../../frontend'), day = 864e5, soon = n => new Date(Date.now() + n * day).toISOString()
fs.mkdirSync(out, { recursive: true })
const at = '2026-11-02T08:00:00Z', accounts = { Claude: [
  { id: 'a1', label: 'Mara', email: 'mara@example.com', organization: 'Example Studio', createdAt: at, isDefault: true },
  { id: 'a2', label: 'Build server', kind: 'setup-token', expiresAt: soon(290), createdAt: at, sessions: 2 },
  { id: 'a3', label: 'Night routines', kind: 'setup-token', expiresAt: soon(9), createdAt: at, isExhausted: false },
  { id: 'a4', label: 'Old laptop', kind: 'setup-token', needsLogin: true, createdAt: at }], Codex: [{ id: 'c1', label: 'Mara', email: 'mara@example.com', createdAt: at, isDefault: true }] }
const session = { id: 's1', title: 'Two invoices for order 10482', owner: 'dev', mode: 'Interactive', uiMode: 'workspace', phase: 'Running', agent: 'Claude', authMode: 'Subscription', credentialId: 'a2', resolvedCredentialId: 'a2', repos: [], createdAt: at, browser: { state: 'Stopped', phase: 'Stopped' }, mcpServerIds: [], allowedTools: [], secretGrants: [], secretIds: [], effectiveSecrets: [] }
const answers = { '/api/config': { authority: '', authMode: 'standIn', version: '0.0.0' }, '/api/agents/allowed': { agents: ['Claude', 'Codex'] }, '/api/sessions': [session], '/api/sessions/s1': session, '/api/credentials': { claudeSubscription: true, codexSubscription: true, gitPats: [] }, '/api/credentials/accounts': accounts, '/api/admin/access': { isAdmin: false, adminDesignated: true }, '/api/needs-you': { decisions: [], approvals: [] }, '/api/session-defaults': { autoApprove: false } }
const hub = http.createServer((req, res) => { const { pathname } = new URL(req.url, 'http://x'); req.resume(); res.setHeader('content-type', 'application/json'); const found = answers[pathname]; res.end(found ? JSON.stringify(found) : /(?:status|summary|settings|presentation|guide|limit|capabilities|trailer)$/.test(pathname) ? '{}' : '[]') })
await new Promise(ok => hub.listen(8080, '127.0.0.1', ok))
const vite = spawn(process.execPath, [path.join(frontend, 'node_modules/vite/bin/vite.js'), '--config', path.join(here, 'vite.config.mjs')], { cwd: frontend, stdio: 'ignore', env: { ...process.env, CACHE_DIR: path.join(path.resolve(out), '.vite') } })
for (let i = 0; i < 100; i++) { try { await fetch('http://127.0.0.1:5173/'); break } catch { await new Promise(ok => setTimeout(ok, 200)) } }
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
let failed = 0
const say = (ok, text) => { if (!ok) { failed++; console.log('FAIL ' + text) } }
const claude = '[data-provider-accounts-for="Claude"]'
const CASES = {
  list: {}, form: { go: async p => { await p.locator('[data-add-setup-token]').click(); await p.locator('[data-setup-label]').fill('Build server'); await p.locator('[data-setup-token]').fill('sk-ant-oat01-' + 'made-up-'.repeat(4)) }, look: '.token-form' },
  wrong: { go: async p => { await p.locator('[data-add-setup-token]').click(); await p.locator('[data-setup-label]').fill('Build server'); await p.locator('[data-setup-token]').fill('sk-ant-' + 'api03-made-up'); await p.locator('[data-setup-store]').click() }, look: '.token-form' },
  replace: { go: p => p.locator('[data-provider-account="a4"] [data-token-replace]').click(), look: '.token-form' },
  remove: { go: p => p.locator('[data-provider-account="a2"] [data-account-remove]').click(), look: '[data-provider-account="a2"]' },
  picker: { path: '/', go: async (p, phone) => { const b = p.getByRole('button', { name: 'New task' }); if (phone) await p.locator('[data-phone-new]').click(); else await b.first().click(); await p.locator('textarea').first().fill('Check the nightly stock import'); if (!await p.locator('[data-account-select]').isVisible().catch(() => false)) await p.locator('[data-developer] summary, [data-agent-summary], [data-developer] button').first().click().catch(() => {}); await p.locator('[data-account-select]').waitFor(); await p.locator('[data-account-select]').selectOption('a3'); await p.evaluate(() => { const s = document.querySelector('[data-account-select]'); s.size = s.options.length; s.style.height = 'auto' }) }, look: '[data-account-choice]', root: '[data-account-choice]' },
  session: { path: '/s/s1', go: async p => { await p.getByRole('button', { name: /^Session actions/ }).last().click(); await p.locator('[data-account-switch]').waitFor(); await p.waitForTimeout(300) }, root: '[data-account-switch]' }
}
for (const [key, one] of Object.entries(CASES)) { if (only && only !== key) continue
  for (const [width, height] of [[1440, 900], [390, 844]]) for (const theme of ['light', 'dark']) {
    const name = `b-${key}-${width}-${theme}`, phone = width === 390, p = await browser.newPage({ viewport: { width, height }, colorScheme: theme, hasTouch: phone, isMobile: phone })
    p.setDefaultTimeout(7000); const errors = []; p.on('pageerror', e => errors.push(e.message))
    try {
      await p.goto('http://127.0.0.1:5173' + (one.path || '/settings/credentials')); if (!one.path) await p.locator(claude + ' li').first().waitFor()
      await one.go?.(p, phone); await p.evaluate(s => document.querySelector(s)?.scrollIntoView({ block: 'center' }), one.look || (one.path ? 'x' : claude)); await p.waitForTimeout(300)
      await p.screenshot({ path: path.join(out, name + '.png') })
      const seen = await p.evaluate(({ root, need }) => { const el = document.querySelector(root); return { small: [...el.querySelectorAll('button, select, input, summary')].filter(e => e.getClientRects().length).map(e => [e.textContent.trim().slice(0, 24), e.getBoundingClientRect()]).filter(([, r]) => r.width < need || r.height < need).map(([t, r]) => `${t} ${Math.round(r.width)}x${Math.round(r.height)}`), wide: document.documentElement.scrollWidth > innerWidth || [...el.querySelectorAll('button, input, select')].some(e => e.getClientRects().length && e.getBoundingClientRect().right > innerWidth - 8) } }, { root: one.root || claude, need: phone ? 44 : 24 })
      if (theme === 'light' && seen.small.length) console.log(`small ${name}: ${[...new Set(seen.small)].join(', ')}`)
      say(!seen.wide, name + ': scrolls sideways'); say(!errors.length, name + ': ' + errors.join(' | '))
    } catch (e) { await p.screenshot({ path: path.join(out, 'error-' + name + '.png') }).catch(() => {}); say(false, name + ': ' + String(e.message).split('\n')[0]) }
    await p.close() } }
await browser.close(); vite.kill(); hub.close(); hub.closeAllConnections(); console.log(failed ? failed + ' failed' : 'ALL PASS'); process.exit(failed ? 1 : 0)
