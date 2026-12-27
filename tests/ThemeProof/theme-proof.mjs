// Light/dark theme proof (#609): screenshots of the main screens in both themes at 1440 and 390
// px, an axe-core WCAG 2 AA scan of each, and a first-paint check. See README.md.
//
// The API is answered in the page (page.route) with fixed data, so the screens are the real
// frontend served by Vite with no backend. Nothing here talks to a real instance.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core')
const UI = process.env.UI_URL || 'http://127.0.0.1:5173'
const OUT = process.env.OUT || 'theme-proof-out'
const AXE = process.env.AXE_JS
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null
const THEMES = process.env.THEMES ? process.env.THEMES.split(',') : ['light', 'dark']
mkdirSync(OUT, { recursive: true })

const now = Date.now()
const iso = ms => new Date(now + ms).toISOString()
const base = { agent: 'Claude', authMode: 'Subscription', mode: 'Interactive', uiMode: 'chat', accessRole: 'Owner',
  createdAt: iso(-3600e3), lastActivityAt: iso(-60e3), expiresAt: iso(3 * 3600e3), autoDeleteFrom: 'lastActivity', browser: { phase: 'Stopped' } }
const sessions = [
  // Terminal transport: the Workspace reads its conversation from /conversation (the fixture's
  // entries) instead of a live stream.
  { ...base, id: 's-run', title: 'Release notes for 2.4', phase: 'Running', agent: 'Codex', uiMode: 'terminal', autoApprove: true, browser: { phase: 'Running' }, repos: [{ url: 'https://example.com/acme/web.git' }] },
  { ...base, id: 's-ask', title: 'Migrate billing tables', phase: 'Running', questionPending: true },
  { ...base, id: 's-sched', title: 'Nightly dependency check', phase: 'Scheduled', mode: 'Scheduled', schedule: '0 3 * * *' },
  { ...base, id: 's-fail', title: 'Flaky upload test', phase: 'Failed', agent: 'Codex' },
  { ...base, id: 's-paused', title: 'Docs restructure', phase: 'Paused', agent: 'OpenCode' },
  { ...base, id: 's-done', title: 'Changelog draft', phase: 'Succeeded', mode: 'Autonomous', expiresAt: null }
]
const entries = [
  { role: 'user', text: 'Write the release notes for 2.4 and check the changelog links.' },
  { role: 'assistant', text: '## Plan\n\nI will read `CHANGELOG.md`, group the entries and **check every link**.\n\n```js\nconst links = notes.match(/https:\\/\\/\\S+/g)\n```\n\n| Section | Entries |\n| --- | --- |\n| Features | 7 |\n| Fixes | 12 |\n\n> Two links point at a moved page.' },
  { role: 'tool', tool: 'Bash', text: 'npm run lint:links' },
  { role: 'result', text: '2 broken links found' },
  { role: 'assistant', text: 'Two links were broken; I fixed them in `docs/upgrade.md`. Waiting for approval to push.' }
]
const diff = { comparison: 'base', repositories: [{ path: 'docs-site', base: 'a1b2c3d4e5f6a7b8', files: [{ path: 'docs/upgrade.md',
  patch: '@@ -10,4 +10,4 @@\n Upgrade steps\n-See https://example.com/old-page\n+See https://example.com/upgrade\n-Old line\n+New line\n context' }] }] }

function api(path, method) {
  if (path === '/api/config') return { authority: '', version: '2.4.0-proof' }
  if (path === '/api/admin/access') return { isAdmin: true, adminDesignated: true, user: 'owner@example.com' }
  if (path === '/api/sessions' && method === 'GET') return sessions
  if (path === '/api/agents/allowed') return { agents: ['Claude', 'Codex', 'Cursor', 'OpenClaw', 'OpenCode'] }
  if (path === '/api/credentials') return {}
  if (path === '/api/credentials/accounts') return { Claude: [{ id: 'a1', label: 'Work', email: 'me@example.com', isDefault: true }] }
  if (path === '/api/sessions/shared') return []
  // One decision with options and one approval, so Home's "Needs you" inbox shows its cards.
  if (path === '/api/needs-you') return {
    decisions: [{ id: 'd1', sessionId: 's-run', createdAt: iso(-600e3), urgency: 'high', canAnswer: true,
      question: 'Deploy the docs site to staging.example.com now?', options: ['Deploy', 'Wait'], allowText: true,
      context: 'The build is green.' }],
    approvals: [{ id: 'p1', sessionId: 's-run', createdAt: iso(-120e3), canAnswer: true, tool: 'Bash',
      descriptor: 'npm publish', summary: 'Publish the package' }]
  }
  if (path === '/api/admin/overview') return {
    license: { valid: true, present: true, plan: 'Team', org: 'Example Org', seats: 10, expiresAt: iso(200 * 86400e3) },
    lastCheckIn: iso(-3600e3), featuresStopAt: iso(30 * 86400e3),
    users: [
      { owner: 'u1', displayName: 'Ada Example', email: 'ada@example.com', licensed: true, updatedAt: iso(-86400e3) },
      { owner: 'u2', displayName: 'Ben Example', email: 'ben@example.com', licensed: false, updatedAt: iso(-3 * 86400e3) }
    ]
  }
  if (/\/sessions\/[^/]+$/.test(path)) return sessions.find(s => path.endsWith('/' + s.id)) || sessions[0]
  if (path.endsWith('/conversation')) return { source: 'native', offset: 0, nextOffset: entries.length, length: entries.length, entries }
  if (path.endsWith('/permissions')) return path.includes('s-run')
    ? [{ id: 'p1', tool: 'Bash', summary: 'git push origin release/2.4', createdAt: iso(-20e3) }] : []
  if (path.endsWith('/files/capabilities')) return { canUpload: true, canRead: true, limits: { presentationPollMilliseconds: 30000 } }
  if (path.endsWith('/files/presentation')) return { revision: 0, fileId: null }
  if (path.endsWith('/files')) return [{ id: 'f'.repeat(32), name: 'release-notes.md', mimeType: 'text/markdown', size: 2048, state: 'Ready' }]
  if (path.endsWith('/diff')) return diff
  if (path.endsWith('/content')) return '# Release notes 2.4\n\n- Faster uploads\n- **Light theme**'
  if (path.endsWith('/messages')) return []
  if (path === '/api/usage/summary') return { totalUsd: 12.4, sessions: 6, days: [] }
  if (path.endsWith('/browser')) return { phase: 'Running' }
  return null
}

const unknown = new Set()
async function newPage(browser, { theme, width, system = 'dark' }) {
  const context = await browser.newContext({ viewport: { width, height: width > 500 ? 900 : 844 }, colorScheme: system,
    deviceScaleFactor: 1, reducedMotion: 'reduce' })
  await context.addInitScript(t => { if (t) localStorage.setItem('agenthub.theme', t) }, theme)
  await context.route(url => new URL(url).pathname.startsWith('/api/'), async route => {
    const url = new URL(route.request().url())
    const data = api(url.pathname, route.request().method())
    if (data === null) unknown.add(`${route.request().method()} ${url.pathname}`)
    if (typeof data === 'string') return route.fulfill({ status: 200, contentType: 'text/markdown', body: data })
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data ?? []) })
  })
  // Every terminal socket prints the same ANSI sample, so the terminal screenshots show all
  // sixteen colours, dim text and 24-bit colours on the theme's background.
  await context.routeWebSocket(/\/ws\//, ws => {
    if (!/\/(terminal|shell)$/.test(new URL(ws.url()).pathname)) return
    const row = (from, label) => Array.from({ length: 8 }, (_, i) => `\x1b[${from + i}m ${label}${i} \x1b[0m`).join('')
    ws.send([
      '\x1b[1mcodex\x1b[0m  release/2.4  \x1b[2m(dim) ~/work/docs\x1b[0m',
      row(30, 'fg'), row(90, 'br'),
      '\x1b[38;2;255;255;120mtruecolour yellow\x1b[0m  \x1b[38;2;230;230;230mtruecolour near-white\x1b[0m  \x1b[38;2;90;169;245mtruecolour blue\x1b[0m',
      '\x1b[32m+ added line\x1b[0m   \x1b[31m- removed line\x1b[0m   \x1b[33mwarning: 2 links\x1b[0m',
      '> '
    ].join('\r\n'))
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  return { context, page, errors }
}

// Files and Changes are views of their own in the session bar (#783).
async function openView(page, name) {
  await page.locator(`[data-session-bar] [data-view="${name}"]`).dispatchEvent('click')
  await page.waitForTimeout(500)
}

const SCREENS = {
  'sign-in': { config: { authority: 'https://idp.example.com', clientId: 'agenthub' }, path: '/' },
  home: { path: '/' },
  sessions: { path: '/', action: async page => { await page.getByText('All sessions').dispatchEvent('click') } },
  workspace: { path: '/s/s-run', wait: '[data-approval]' },
  'workspace-question': { path: '/s/s-ask' },
  files: { path: '/s/s-run', action: page => openView(page, 'files') },
  changes: { path: '/s/s-run', action: page => openView(page, 'changes') },
  terminal: { path: '/s/s-run', action: async page => { await page.getByRole('button', { name: 'Terminal', exact: true }).dispatchEvent('click') } },
  'new-session': { path: '/', action: async page => { await page.locator('button[data-new-task]').first().dispatchEvent('click') } },
  // Interface has no URL of its own; it is reached from the settings menu.
  'settings-interface': { path: '/settings/profile', action: async page => {
    await page.locator('[data-settings-tab="interface"]').dispatchEvent('click')
  } },
  'admin-users': { path: '/settings/users' },
  'admin-license': { path: '/settings/license' }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
const results = []
for (const theme of THEMES) {
  for (const width of [1440, 390]) {
    for (const [name, screen] of Object.entries(SCREENS)) {
      if (ONLY && !ONLY.includes(name)) continue
      const { context, page, errors } = await newPage(browser, { theme, width })
      if (screen.config) await context.route('**/api/config', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(screen.config) }))
      // Not networkidle: the app polls, so the network never goes quiet.
      await page.goto(UI + screen.path, { waitUntil: 'load' })
      await page.waitForTimeout(1200)
      if (screen.wait) await page.waitForSelector(screen.wait, { timeout: 5000 }).catch(() => {})
      if (screen.action) { await screen.action(page); await page.waitForTimeout(600) }
      await page.waitForTimeout(400)
      const shot = join(OUT, `${name}-${theme}-${width}.png`)
      await page.screenshot({ path: shot })
      let violations = []
      if (AXE) {
        await page.addScriptTag({ path: AXE })
        violations = await page.evaluate(async () => {
          const r = await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })
          return r.violations.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.map(n => ({ target: n.target.join(' '), summary: n.failureSummary.split('\n').slice(0, 2).join(' ') })) }))
        })
      }
      const dataTheme = await page.evaluate(() => document.documentElement.dataset.theme)
      const contrast = violations.filter(v => v.id === 'color-contrast')
      results.push({ screen: name, theme, width, dataTheme, errors, contrastNodes: contrast.reduce((n, v) => n + v.nodes.length, 0),
        otherViolations: violations.filter(v => v.id !== 'color-contrast').map(v => `${v.id}(${v.nodes.length})`), contrast })
      console.log(`${name.padEnd(20)} ${theme.padEnd(5)} ${String(width).padEnd(4)} data-theme=${dataTheme} contrast=${results.at(-1).contrastNodes} other=${results.at(-1).otherViolations.join(',') || '-'} errors=${errors.length}`)
      await context.close()
    }
  }
}

// First paint: the app's own script is refused, so only index.html, the boot script and the
// stylesheet <link> of the built page apply. What the page shows then is what the first frame
// shows. Without the boot script it is the dark default in every case. Run against `vite preview`
// for the background colour: the dev server injects CSS from JavaScript, so there only
// data-theme can be read.
const firstPaint = []
for (const [stored, system, expected] of [['light', 'dark', 'light'], [null, 'light', 'light'], ['dark', 'light', 'dark'], ['system', 'dark', 'dark']]) {
  const { context, page } = await newPage(browser, { theme: stored, width: 1440, system })
  await context.route(url => /\/src\/main\.js$|\/assets\/index-[^/]+\.js$/.test(url.pathname ?? new URL(url).pathname), r => r.abort())
  await page.goto(UI + '/', { waitUntil: 'load' })
  const seen = await page.evaluate(() => ({
    dataTheme: document.documentElement.dataset.theme ?? null,
    appStarted: !!document.querySelector('#app')?.children.length,
    bodyBackground: getComputedStyle(document.body).backgroundColor
  }))
  firstPaint.push({ stored, system, expected, ...seen, ok: seen.dataTheme === expected && !seen.appStarted })
  await page.screenshot({ path: join(OUT, `first-paint-${stored ?? 'unset'}-${system}.png`) })
  await context.close()
}
console.log('first paint before the app runs:', JSON.stringify(firstPaint))
if (unknown.size) console.log('unanswered API routes (served []):', [...unknown].join(', '))
writeFileSync(join(OUT, 'results.json'), JSON.stringify({ results, firstPaint, unknown: [...unknown] }, null, 2))
await browser.close()
