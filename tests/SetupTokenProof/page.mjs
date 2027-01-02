// See README.md. The real frontend against a stand-in hub; every token and name is made up.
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
  { id: 'a2', label: 'Build server', kind: 'setup-token', expiresAt: soon(290), createdAt: at },
  { id: 'a3', label: 'Night routines', kind: 'setup-token', expiresAt: soon(9), createdAt: at, isExhausted: false },
  { id: 'a4', label: 'Old laptop', kind: 'setup-token', needsLogin: true, createdAt: at }], Codex: [{ id: 'c1', label: 'Mara', email: 'mara@example.com', createdAt: at, isDefault: true }] }
const session = { id: 's1', title: 'Two invoices for order 10482', owner: 'dev', mode: 'Interactive', uiMode: 'workspace', phase: 'Running', agent: 'Claude', authMode: 'Subscription', credentialId: 'a2', resolvedCredentialId: 'a2', repos: [], createdAt: at, browser: { state: 'Stopped', phase: 'Stopped' }, mcpServerIds: [], allowedTools: [], secretGrants: [], secretIds: [], effectiveSecrets: [] }
const answers = { '/api/config': { authority: '', authMode: 'standIn', version: '0.0.0' }, '/api/agents/allowed': { agents: ['Claude', 'Codex'] }, '/api/sessions': [session], '/api/sessions/s1': session, '/api/credentials': { claudeSubscription: true, codexSubscription: true, gitPats: [] }, '/api/credentials/accounts': accounts, '/api/admin/access': { isAdmin: false, adminDesignated: true }, '/api/needs-you': { decisions: [], approvals: [] }, '/api/session-defaults': { autoApprove: false } }
const TOKEN = 'sk-ant-oat01-' + 'made-up-'.repeat(8), sent = []
const hub = http.createServer(async (req, res) => { const { pathname } = new URL(req.url, 'http://x'); let body = ''; for await (const part of req) body += part; res.setHeader('content-type', 'application/json')
  if (/setup-token/.test(pathname)) { sent.push(`${req.method} ${pathname} ${body.includes(TOKEN)}`); const id = pathname.split('/')[5], account = req.method === 'PUT' ? accounts.Claude.find(a => a.id === id) : { id: 'a9', label: JSON.parse(body).label, kind: 'setup-token', createdAt: at }; account.needsLogin = false; account.expiresAt = JSON.parse(body).expiresAt; if (req.method === 'POST') accounts.Claude.push(account); return res.end(JSON.stringify({ account, restarted: req.method === 'PUT' ? 2 : 0, failed: 0 })) }
  const found = answers[pathname]; res.end(found ? JSON.stringify(found) : /(?:status|summary|settings|presentation|guide|limit|capabilities|trailer)$/.test(pathname) ? '{}' : '[]') })
await new Promise(ok => hub.listen(8080, '127.0.0.1', ok))
const vite = spawn(process.execPath, [path.join(frontend, 'node_modules/vite/bin/vite.js'), '--port', '5173', '--strictPort', '--host', '127.0.0.1'], { cwd: frontend, stdio: 'ignore' })
for (let i = 0; i < 100; i++) { try { await fetch('http://127.0.0.1:5173/'); break } catch { await new Promise(ok => setTimeout(ok, 200)) } }
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
let failed = 0
const say = (ok, text) => { if (!ok) { failed++; console.log('FAIL ' + text) } }
const claude = '[data-provider-accounts-for="Claude"]'
const add = async p => { await p.locator('[data-add-setup-token]').click(); await p.locator('[data-setup-label]').fill('Release server') }
const CASES = {
  list: {}, form: { go: async p => { await add(p); await p.locator('[data-setup-token]').fill(TOKEN) }, look: '.token-form' },
  stored: { go: async p => { await add(p); await p.locator('[data-setup-token]').fill(TOKEN); await p.locator('[data-setup-store]').click(); await p.locator('[data-setup-note]').waitFor() }, look: '[data-setup-note]' },
  wrong: { go: async p => { await add(p); await p.locator('[data-setup-token]').fill('sk-ant-' + 'api03-made-up') }, look: '.token-form' },
  replace: { go: p => p.locator('[data-provider-account="a4"] [data-token-replace]').click(), look: '.token-form' },
  replaced: { go: async p => { await p.locator('[data-provider-account="a4"] [data-token-replace]').click(); await p.locator('[data-setup-token]').fill(TOKEN); await p.locator('[data-setup-store]').click(); await p.locator('[data-setup-note]').waitFor() }, look: '[data-setup-note]' },
  stale: { go: async p => { await add(p); await p.locator('[data-setup-token]').fill(TOKEN); await p.route('**/api/credentials/accounts', r => r.abort()); await p.locator('[data-setup-store]').click(); await p.locator('[data-accounts-stale]').waitFor(); await p.locator('[data-add-setup-token]').click(); await p.locator('[data-setup-label]').fill('next') }, look: '[data-accounts-stale]', root: '[data-provider-accounts]' },
  menu: { phone: true, go: p => p.locator('[data-provider-account="a2"] .row-menu button').first().click(), look: '[data-provider-account="a2"]' },
  remove: { go: async (p, phone) => { if (!phone) return p.locator('[data-provider-account="a2"] [data-account-remove]').click(); await p.locator('[data-provider-account="a2"] .row-menu button').first().click(); await p.locator('[data-provider-account="a2"] [data-menu-remove]').click() }, look: '[data-provider-account="a2"]' },
  refused: { path: '/s/s1', notices: ['setup-token-refused'], go: p => p.locator('[data-setup-token-refused]').waitFor(), root: '[data-setup-token-refused]' },
  missing: { path: '/s/s1', notices: ['extension-missing'], go: p => p.locator('[data-extension-missing]').waitFor(), root: '[data-extension-missing]' },
  picker: { path: '/', go: async (p, phone) => { const b = p.getByRole('button', { name: 'New task' }); if (phone) await p.locator('[data-phone-new]').click(); else await b.first().click(); await p.locator('textarea').first().fill('Check the nightly stock import'); if (!await p.locator('[data-account-select]').isVisible().catch(() => false)) await p.locator('[data-developer] summary, [data-agent-summary], [data-developer] button').first().click().catch(() => {}); await p.locator('[data-account-select]').waitFor(); await p.locator('[data-account-select]').selectOption('a3'); await p.evaluate(() => { const s = document.querySelector('[data-account-select]'); s.size = s.options.length; s.style.height = 'auto' }) }, look: '[data-account-choice]', root: '[data-account-choice]' },
  session: { path: '/s/s1', go: async p => { await p.getByRole('button', { name: /^Session actions/ }).last().click(); await p.locator('[data-account-switch]').waitFor(); await p.waitForTimeout(300) }, root: '[data-account-switch]' }
}
for (const [key, one] of Object.entries(CASES)) { if (only && only !== key) continue
  for (const [width, height] of [[1440, 900], [390, 844]]) for (const theme of ['light', 'dark']) {
    if (one.phone && width !== 390) continue
    const name = `b-${key}-${width}-${theme}`, phone = width === 390, p = await browser.newPage({ viewport: { width, height }, colorScheme: theme, hasTouch: phone, isMobile: phone })
    p.setDefaultTimeout(7000); const errors = []; p.on('pageerror', e => errors.push(e.message))
    accounts.Claude.length = 4; Object.assign(accounts.Claude[3], { needsLogin: true, expiresAt: null }); Object.assign(session, { runtimeNotices: one.notices || [], credentialId: one.notices?.[0] === 'setup-token-refused' ? 'a4' : 'a2' })
    try {
      await p.goto('http://127.0.0.1:5173' + (one.path || '/settings/credentials')); if (!one.path) await p.locator(claude + ' li').first().waitFor()
      await one.go?.(p, phone); await p.evaluate(s => document.querySelector(s)?.scrollIntoView({ block: 'center' }), one.look || (one.path ? 'x' : claude)); await p.waitForTimeout(300)
      await p.screenshot({ path: path.join(out, name + '.png') })
      const seen = await p.evaluate(({ root, need }) => { const el = document.querySelector(root); return { small: [...el.querySelectorAll('button, select, input, summary')].filter(e => e.getClientRects().length).map(e => [e.textContent.trim().slice(0, 24), e.getBoundingClientRect()]).filter(([, r]) => r.width < need || r.height < need).map(([t, r]) => `${t} ${Math.round(r.width)}x${Math.round(r.height)}`), wide: document.documentElement.scrollWidth > innerWidth || [...el.querySelectorAll('button, input, select')].some(e => e.getClientRects().length && e.getBoundingClientRect().right > innerWidth - 8) } }, { root: one.root || claude, need: phone ? 44 : 24 })
      if (theme === 'light' && seen.small.length) console.log(`small ${name}: ${[...new Set(seen.small)].join(', ')}`)
      say(!(await p.evaluate(t => document.documentElement.outerHTML.includes(t), TOKEN)), name + ': the token is in the page')
      say(!await p.evaluate(r => [...document.querySelectorAll(r + ' .perm-summary')].some(e => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline'), one.root || claude), name + ': a notice is cut off')
      say(!await p.evaluate(() => { const f = document.querySelector('.token-form'); return f && [...f.querySelectorAll('button, input')].some(e => e.getBoundingClientRect().right > f.getBoundingClientRect().right - 12) }), name + ': sticks out of the form')
      if (key === 'remove') { await p.locator('[data-remove-keep]').click(); await p.waitForTimeout(100); say(await p.evaluate(() => !!document.activeElement.closest('[data-provider-account="a2"]')), name + ': the focus is lost after "Keep"') }
      if (key === 'missing') { await p.locator('[data-extension-missing-dismiss]').click(); await p.reload(); await p.getByText('Session starting').first().waitFor(); await p.waitForTimeout(500); say(!await p.locator('[data-extension-missing]').count(), name + ': back after a reload') }
      say(!seen.wide, name + ': scrolls sideways'); say(!errors.length, name + ': ' + errors.join(' | '))
    } catch (e) { await p.screenshot({ path: path.join(out, 'error-' + name + '.png') }).catch(() => {}); say(false, name + ': ' + String(e.message).split('\n')[0]) }
    await p.close() } }
say(sent.length > 0 === (!only || /stored|replaced|stale/.test(only)) && sent.every(x => x.endsWith('true')), 'sent: ' + sent.join(', '))
await browser.close(); vite.kill(); hub.close(); hub.closeAllConnections(); console.log(failed ? failed + ' failed' : 'ALL PASS'); process.exit(failed ? 1 : 0)
