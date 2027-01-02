// See README.md. The real frontend in Chromium against a stand-in hub: pictures and measurements of the choice
// about a repository's own agent settings.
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

const repos = [{ url: 'https://git.example.com/team/shop.git', branch: 'main', providerId: 'git' }]
const base = { id: 's1', title: 'Fix the checkout', owner: 'demo', mode: 'Interactive', uiMode: 'terminal', phase: 'Running', agent: 'Claude', authMode: 'Subscription', repos, createdAt: '2026-12-31T08:00:00Z',
  repositorySettings: false, canResume: false, cpu: '500m', memory: '1Gi', browser: { state: 'Stopped' }, mcpServerIds: [], allowedTools: [], secretGrants: [], secretIds: [], effectiveSecrets: [] }
const report = (leftOut, present = []) => ({ leftOut, present, own: [] })
const SESSIONS = {
  leftout: { ...base, repositorySettingsReport: report(['.mcp.json', '.claude/settings.json', '.claude/skills/release/SKILL.md', 'packages/shop/.codex/config.toml']) },
  kept: { ...base, repositorySettingsReport: report(['.mcp.json'], ['.claude/settings.json']) },
  cursor: { ...base, agent: 'Cursor', mode: 'Autonomous', repositorySettings: true, repositorySettingsReport: { ...report([]), notAllowed: ['Shell(git push)', 'Shell(npm run release:*)', 'Bash(docker compose up:*)', 'Mcp(linear:*)', 'Write(packages/a-rather-long-folder-name/generated/**/*.ts)'], setAside: ['mv -i -- .claude/settings.json.agenthub-set-aside .claude/settings.json'] } },
  opencode: { ...base, agent: 'OpenCode', repositorySettings: true },
  noanswer: { ...base, repositorySettingsUnanswered: true }, outdated: { ...base, repositorySettingsUnanswered: true, outdatedImage: true },
  routine: { ...base, mode: 'Scheduled', phase: 'Scheduled', schedule: '0 6 * * 1-5', timeZone: 'Etc/UTC', prompt: 'Check the shop' },
  failed: { ...base, phase: 'Failed', canResume: true, failureReason: 'The session did not start, because the agent settings of the repository could not be left out. Start it again, or edit the session and allow the repository\'s agent settings. Reason: fatal: Unable to create \'/workspace/repo/.git/index.lock\': File exists.' }
}
let session = SESSIONS.leftout
const answers = {
  '/api/config': { authority: '', authMode: 'insecureDev', version: '0.0.0', gitEnabled: true, browserEnabled: true }, '/api/agents/allowed': { agents: ['Claude', 'Codex'] },
  '/api/git/providers': [{ id: 'git', displayName: 'Example Git', connected: true }], '/api/session-defaults': { autoApprove: false, chartDefault: false, overridden: false },
  '/api/session-defaults/trailer': { enterprise: false, instance: true, personal: true }, '/api/repository-settings': {}, '/api/admin/access': { isAdmin: false }, '/api/credentials': { claudeSubscription: true }
}
const wrote = []
const hub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x'); let body = ''
  req.on('data', part => { body += part }); req.on('end', () => {
    if (req.method !== 'GET') wrote.push([req.method, url.pathname, body])
    res.setHeader('content-type', 'application/json')
    const list = /projects$/.test(url.pathname) && url.pathname.includes('/git') ? [{ url: repos[0].url, fullName: 'team/shop', defaultBranch: 'main', providerId: 'git' }, { url: 'https://git.example.com/team/docs.git', fullName: 'team/docs', defaultBranch: 'main', providerId: 'git' }] : null
    const found = answers[url.pathname] ?? list ?? (url.pathname === '/api/sessions' ? [session] : /^\/api\/sessions\/s1$/.test(url.pathname) ? session : undefined)
    if (found === undefined) { if (/(?:status|summary|settings)$/.test(url.pathname)) return res.end('{}'); return res.end('[]') }
    res.end(JSON.stringify(found))
  })
})
await new Promise(ok => hub.listen(8080, '127.0.0.1', ok))
const vite = spawn(process.execPath, [path.join(frontend, 'node_modules/vite/bin/vite.js'), '--port', '5173', '--strictPort', '--host', '127.0.0.1'], { cwd: frontend, stdio: 'ignore' })
for (let i = 0; i < 100; i++) { try { await fetch('http://127.0.0.1:5173/'); break } catch { await new Promise(ok => setTimeout(ok, 200)) } }
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
let failed = 0
const say = (ok, text) => { if (!ok) failed++; console.log((ok ? 'PASS ' : 'FAIL ') + text) }

async function pickRepository(page, { paste } = {}) {
  const create = page.getByRole('button', { name: 'New task' }).first()
  if (!await create.isVisible().catch(() => false)) await page.locator('button:has-text("☰"), [aria-label*="menu" i], [aria-label*="sidebar" i]').first().click()
  await create.click()
  await page.locator('textarea').first().fill('Fix the checkout in the shop')
  const section = page.locator('[data-developer] summary, [data-developer] button').first()
  if (!await page.locator('[data-new-repositories]').isVisible().catch(() => false)) await section.click()
  const card = page.locator('[data-new-repositories]')
  if (paste) { await card.getByLabel('Clone URL').fill('https://elsewhere.example.com/someone/tool.git'); await card.getByRole('button', { name: 'Add' }).click() }
  else await card.getByText('team/shop').click()
  await page.waitForTimeout(500)
  return card
}
const openProblems = async page => { await page.locator('[data-session-problems] button').first().click(); await page.locator('[data-repository-settings-note]').waitFor() }
const openMenu = async page => { await page.getByRole('button', { name: /^Session actions/ }).last().click(); await page.locator('[data-edit-session]').waitFor() }
const openEdit = async page => { await openMenu(page); await page.locator('[data-edit-session]').click(); await page.locator('[data-repository-settings]').waitFor({ state: 'attached' })
  if (!await page.locator('[data-repository-settings]').isVisible()) await page.locator('[data-developer] summary, [data-developer] button').first().click() }
const CASES = {
  'new-task-picked': { path: '/', go: page => pickRepository(page), check: async (page, name) => say(await page.locator('[data-repository-settings]').isChecked(), name + ': on for a listed repository') },
  'new-task-pasted': { path: '/', go: page => pickRepository(page, { paste: true }), check: async (page, name) => say(!await page.locator('[data-repository-settings]').isChecked(), name + ': off for another address') },
  'session-left-out': { session: 'leftout', path: '/s/s1', go: openMenu, check: async (page, name) => say(await page.locator('[data-session-problems]').count() === 0 && await page.locator('[data-repository-settings-note]').isVisible(), name + ': in the menu and not a problem') },
  'session-cursor': { session: 'cursor', path: '/s/s1', go: openMenu, check: async (page, name) => say(await page.locator('[data-session-problems]').count() === 0 && await page.locator('[data-repository-commands-note]').isVisible(), name + ': in the menu and not a problem') },
  'edit-opencode': { session: 'opencode', path: '/s/s1', go: openEdit }, 'session-outdated': { session: 'outdated', path: '/s/s1', go: openProblems }, edit: { session: 'leftout', path: '/s/s1', go: openEdit }, 'edit-routine': { session: 'routine', path: '/s/s1', go: openEdit }, 'session-kept': { session: 'kept', path: '/s/s1', go: openProblems },
  'session-no-answer': { session: 'noanswer', path: '/s/s1', go: openProblems }, 'session-failed': { session: 'failed', path: '/s/s1', go: openProblems },
  webhooks: { path: '/settings/webhooks', go: async page => { const box = page.locator('[data-repository-settings]'); await box.waitFor(); await box.scrollIntoViewIfNeeded(); return box } }
}
if (process.env.BEFORE) for (const key of Object.keys(CASES)) if (!key.startsWith('new-task-picked')) delete CASES[key]
for (const [key, one] of Object.entries(CASES)) {
  if (only && !key.startsWith(only)) continue
  session = SESSIONS[one.session] || SESSIONS.leftout
  for (const [width, height] of [[1440, 900], [390, 844]]) for (const colorScheme of ['light', 'dark']) {
    const name = `${key}-${width}-${colorScheme}`
    const page = await browser.newPage({ viewport: { width, height }, colorScheme, hasTouch: width === 390, isMobile: width === 390, deviceScaleFactor: 1 })
    page.setDefaultTimeout(8000)
    try {
      await page.goto('http://127.0.0.1:5173' + one.path)
      await page.waitForTimeout(700)
      const target = await one.go(page)
      await page.waitForTimeout(250)
      if (target) await target.scrollIntoViewIfNeeded()
      // The footer of New task covers the bottom, so the box goes to the middle.
      await page.evaluate(() => document.querySelector('label.repository-settings')?.scrollIntoView({ block: 'center' }))
      await page.screenshot({ path: path.join(out, (process.env.BEFORE ? 'before-' : '') + name + '.png') })
      if (one.check && !process.env.BEFORE) await one.check(page, name)
      if (colorScheme === 'light' && !process.env.BEFORE) {
        const sizes = await page.evaluate(() => [...document.querySelectorAll('label.repository-settings, [data-repository-settings-allow]')].filter(e => e.offsetParent).map(e => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] }))
        const need = width === 390 ? 44 : 24
        say(sizes.every(([w, h]) => w >= need && h >= need), `${name}: targets ${JSON.stringify(sizes)} at least ${need} px`)
        say(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ': no sideways scrolling')
      }
    } catch (error) { await page.screenshot({ path: path.join(out, 'error-' + name + '.png') }).catch(() => {}); say(false, name + ': ' + String(error.message).split('\n')[0]) }
    await page.close()
  }
}
await browser.close(); vite.kill(); hub.close(); hub.closeAllConnections()
console.log(failed ? failed + ' failed' : 'ALL PASS'); process.exit(failed ? 1 : 0)
