// See README.md. Pictures and measurements of the real page against a stand-in hub with made-up skills.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { answer, SEARCH } from './fixtures.js'
import { openBrowser, serveFrontend } from './browser.mjs'
const [out] = process.argv.slice(2)
if (!out) { console.error('usage: CHROMIUM=… PLAYWRIGHT=<folder with node_modules> node page.mjs <output folder>'); process.exit(2) }
fs.mkdirSync(out, { recursive: true })
const session = { id: 's1', title: 'Two invoices for order 10482', owner: 'dev', mode: 'Interactive', uiMode: 'workspace', phase: 'Running', agent: 'Claude', authMode: 'Subscription', projectId: 'shop', repos: [], createdAt: '2027-01-01T08:00:00Z', canResume: false, browser: { state: 'Stopped', phase: 'Stopped' }, mcpServerIds: [], allowedTools: [], secretGrants: [], secretIds: [], effectiveSecrets: [] }
const file = (id, name, size, mimeType) => ({ id, name, size, mimeType, state: 'Ready', createdAt: session.createdAt })
const answers = {
  '/api/config': { authority: '', authMode: 'standIn', version: '0.0.0' }, '/api/agents/allowed': { agents: ['Claude'] }, '/api/sessions': [session], '/api/sessions/s1': session, '/api/projects': [{ id: 'shop', name: 'Web shop', sortOrder: 0 }],
  '/api/sessions/s1/files': [file('f1', 'invoices-of-order-10482.md', 2300, 'text/markdown'), file('f2', 'letter-to-the-customer.pdf', 48200, 'application/pdf')], '/api/admin/access': { isAdmin: false, adminDesignated: true }, '/api/needs-you': { decisions: [], approvals: [] }
}
let broken = false
const hub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x'); req.resume()
  res.setHeader('content-type', 'application/json')
  const skills = answer(url)
  if (skills !== undefined) { if (broken) { res.statusCode = 503; return res.end('{"error":"The hub is restarting."}') } return res.end(JSON.stringify(skills)) }
  if (url.pathname.endsWith('/content')) { res.setHeader('content-type', 'text/markdown'); return res.end('# Invoices of order 10482\n\nTwo invoices, two payments. The newer one was refunded.\n') }
  const found = answers[url.pathname]
  res.end(found ? JSON.stringify(found) : /(?:status|summary|settings|presentation|guide|limit|capabilities)$/.test(url.pathname) ? '{}' : '[]')
})
await new Promise(ok => hub.listen(8080, '127.0.0.1', ok))
const stopFrontend = await serveFrontend(), browser = await openBrowser()
let failed = 0
const say = (ok, text) => { if (!ok) { failed++; console.log('FAIL ' + text) } }
const settled = page => page.waitForFunction(() => !document.querySelector('[aria-busy="true"]') && !/Loading|Comparing/.test(document.querySelector('.skills-page:not([style*="none"])')?.textContent || ''))
const choose = key => async (page, phone) => phone ? page.locator('[data-library-select]').selectOption(key) : page.locator(`[data-library="${key}"]`).click()
const CASES = {
  overview: {}, library: { go: choose('project:shop') }, search: { go: page => page.locator('[data-skills-search]').fill(SEARCH) },
  open: { path: '/skills/k0' }, diff: { path: '/skills/k0', go: page => page.locator('[data-skill-changes]').click() },
  restore: { path: '/skills/k0', go: async page => { await page.locator('[data-skill-changes]').click(); await page.locator('[data-skill-version="6"]').click(); await page.locator('[data-skill-restore]').click() } },
  empty: { go: choose('project:travel') }, error: { broken: true }, session: { path: '/skills?session=s1' },
  link: { path: '/s/s1', root: '[data-files-pane]', go: async page => { await page.getByRole('button', { name: 'Files', exact: true }).first().click(); await page.locator('[data-session-skills]').waitFor() } }
}
for (const [key, one] of Object.entries(CASES)) for (const [width, height] of [[1440, 900], [390, 844]]) for (const theme of ['light', 'dark']) {
  const name = `b-${key}-${width}-${theme}`, phone = width === 390
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme, hasTouch: phone, isMobile: phone })
  page.setDefaultTimeout(10000)
  const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('dialog', d => { errors.push('dialog'); void d.dismiss() })
  broken = !!one.broken
  try {
    // Not the first visit, so a phone shows the list and not the explanation.
    await page.addInitScript(() => localStorage.setItem('agenthub.skills.explained', '1'))
    await page.goto('http://127.0.0.1:5173' + (one.path || '/skills'))
    if (!one.root) await page.locator('.skills-page:visible').first().waitFor()
    await one.go?.(page, phone)
    if (key === 'search') await page.locator('[data-skills-hits]').waitFor()
    if (!one.root) await settled(page)
    await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(250)
    await page.screenshot({ path: path.join(out, name + '.png') })
    const seen = await page.evaluate(({ root, need }) => {
      const el = [...document.querySelectorAll(root)].find(e => e.offsetParent || e.getClientRects().length)
      const shown = [...el.querySelectorAll('button, select, input, a')].filter(e => e.getClientRects().length)
      const first = el.querySelector('.skill-row')
      return { small: shown.map(e => [e.textContent.trim().slice(0, 30), e.getBoundingClientRect()]).filter(([, r]) => r.width < need || r.height < need).map(([t, r]) => `${t} ${Math.round(r.width)}x${Math.round(r.height)}`),
        wide: document.documentElement.scrollWidth > innerWidth || el.scrollWidth > el.clientWidth + 1, ran: window.__ran, image: !!el.querySelector('img'), first: first && Math.round(first.getBoundingClientRect().top) }
    }, { root: one.root || '.skills-page', need: phone ? 44 : 24 })
    say(!seen.small.length, `${name}: targets too small: ${seen.small.join(', ')}`)
    say(!seen.wide, `${name}: scrolls sideways`)
    say(!errors.length, `${name}: page errors: ${errors.join(' | ')}`)
    say(!seen.ran && !seen.image, `${name}: text of a skill became markup`)
    if (theme === 'light' && seen.first) console.log(`${name}: first skill at ${seen.first} px`)
  } catch (e) { await page.screenshot({ path: path.join(out, 'error-' + name + '.png') }).catch(() => {}); say(false, `${name}: ${String(e.message).split('\n')[0]}`) }
  await page.close()
}
await browser.close(); stopFrontend(); hub.close(); hub.closeAllConnections()
console.log(failed ? failed + ' failed' : 'ALL PASS'); process.exit(failed ? 1 : 0)
