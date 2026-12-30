// What the page says when the hub is down, refuses, or has nothing to show (#906). The hub is a stand-in.
// Run: UI=http://<frontend> OUT=<dir> PLAYWRIGHT_FROM=<file next to node_modules> node plain-states.mjs
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, OUT } = process.env
mkdirSync(OUT, { recursive: true })
const now = new Date().toISOString()
const session = (id, more) => ({ id, title: 'Shop texts', phase: 'Running', mode: 'Interactive', agent: 'Claude', authMode: 'Subscription', uiMode: 'terminal', accessRole: 'Owner', createdAt: now, lastActivityAt: now, repos: [], projectId: 'p1', ...more })
const nobody = {
  config: { authority: '', authMode: 'oidc', version: '', gitEnabled: false, browserEnabled: true }, sessions: [], 'sessions/shared': [], projects: [],
  'needs-you': { decisions: [], approvals: [] }, 'admin/access': { isAdmin: false }, 'agents/allowed': { agents: ['Claude', 'Codex'] }, 'credentials/accounts': {},
  credentials: { anthropicApiKey: true }, 'session-defaults': { autoApprove: false }, 'mcp-servers': [], secrets: [], 'me/onboarding': { version: 1, done: [], demoSessionIds: [] }
}
const somebody = { ...nobody, projects: [{ id: 'p1', name: 'Web shop', accessRole: 'Owner', secretIds: [], mcpServerIds: [] }],
  sessions: [session('s1'), session('s2', { title: 'Weekly report', mode: 'Scheduled', phase: 'Scheduled', schedule: '0 7 * * 1' })] }
const PAGE = { status: 502, contentType: 'text/html', body: '<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>' }
const failed = []
const browser = await chromium.launch()
async function walk(width, theme) {
  const phone = width === 390, tag = `${width}-${theme}`
  async function on(name, path, data, refuse, run) {
    const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
    await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
    const page = await context.newPage(); page.setDefaultTimeout(8000)
    const asked = {}, hub = { refuse }
    await page.route('**/api/**', route => {
      const request = route.request(), what = new URL(request.url()).pathname.replace('/api/', '')
      asked[what] = (asked[what] || 0) + 1
      const no = hub.refuse?.(what, request.method())
      if (no) return route.fulfill(no)
      const id = what.match(/^sessions\/(s\d)$/)?.[1]
      return route.fulfill({ json: id ? data.sessions.find(s => s.id === id) : data[what] ?? (/files$/.test(what) ? { files: [] } : []) })
    })
    await page.routeWebSocket(/\/ws\//, () => {})
    const check = (ok, words) => { console.log(ok ? 'ok  ' : 'FAIL', tag, name, words); if (!ok) failed.push(`${tag} ${name}: ${words}`) }
    try {
      await page.goto(UI + path); await page.waitForSelector('.shell'); await page.waitForTimeout(700)
      await run({ page, hub, asked, check, text: () => page.innerText('body') })
      check(!await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), 'nothing is wider than the page')
    } catch (e) { check(false, e.message.split('\n')[0]) }
    await page.screenshot({ path: `${OUT}/${name}-${tag}.png` })
    await context.close()
  }
  const inView = (page, selector) => page.locator(selector).evaluate(e => {
    const r = e.getBoundingClientRect(), top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && (e === top || e.contains(top))
  })

  await on('projects-down', '/', somebody, what => what === 'projects' && PAGE, async ({ page, check, text }) => {
    check((await text()).includes('Shop texts'), 'the sessions are there')
    check(!/Give an agent a task/.test(await text()), 'it is not the empty account')
    check(await page.locator('[data-load-problem]').isVisible(), 'the notice is there')
  })
  await on('all-down', '/', somebody, what => /^(sessions|projects|needs-you)/.test(what) && PAGE, async ({ page, hub, asked, check, text }) => {
    check(!/Give an agent a task/.test(await text()), 'it is not the empty account')
    await page.waitForTimeout(12_000)
    check(await page.locator('[data-load-problem]').count() === 1, 'one notice, still there after twelve seconds')
    check(!/502|nginx|</.test(await page.locator('[data-load-status]').innerText().catch(() => '<')), 'no page of the proxy in it')
    check(asked.sessions <= 2, `asked ${asked.sessions} times in twelve seconds`)
    await page.screenshot({ path: `${OUT}/all-down-notice-${tag}.png` })
    hub.refuse = null
    await page.locator('[data-load-again]').click(); await page.waitForTimeout(500)
    check((await text()).includes('Shop texts') && !await page.locator('[data-load-problem]').count(), 'Try now brings the sessions and takes the notice away')
  })
  const start = async page => {
    if (phone) await page.locator('[data-phone-new]').click()
    else await page.locator('button[data-new-task]').first().click()
    await page.locator('textarea[data-new-task]').fill('Tidy the texts')
    await page.locator('[data-submit]').click(); await page.waitForTimeout(400)
  }
  const refusal = answer => (what, method) => method === 'POST' && what === 'sessions' && answer
  await on('task-refused', '/', somebody, refusal({ status: 400, json: { error: 'The project no longer exists.' } }), async ({ page, check }) => {
    await start(page)
    const error = page.locator('.finish .err')
    check(await error.count() === 1 && await error.innerText() === 'The project no longer exists.', 'the plain sentence')
    check(await error.count() === 1 && await inView(page, '.finish .err') && await inView(page, '[data-submit]'), 'on the screen together with Start task')
  })
  await on('task-proxy', '/', somebody, refusal(PAGE), async ({ page, check, text }) => {
    await start(page)
    check(/The server is not responding right now \(HTTP 502\)/.test(await text()) && !/nginx/.test(await text()), 'a sentence instead of the proxy page')
  })
  await on('no-sessions', '/sessions', nobody, null, async ({ check, text }) => check(/No sessions yet\./.test(await text()), 'No sessions yet.'))
  await on('routine', '/s/s2', somebody, null, async ({ check, text }) => check(/It appears here after this routine has run\./.test(await text()), 'the routine has not run'))
  await on('pause', '/s/s1', somebody, what => /pause|save/.test(what) && { status: 409, json: { code: 'save_confirmation_required', version: 'v', error: 'Not saved.', reason: 'The hub could not confirm a new save.', saved: new Date(Date.now() - 7_200_000).toISOString() } }, async ({ page, check }) => {
    if (phone) { await page.locator('button[aria-label^="Session actions"]:visible').first().click(); await page.locator('[data-menu-pause]').click() }
    else await page.locator('button[aria-label="Pause"]:visible').first().click()
    const dialog = page.locator('dialog[open]')
    const said = await dialog.innerText()
    check(/could not confirm a new save\. Last confirmed save: .*2 hours ago/.test(said) && /Keep running/.test(said) && /Pause anyway/.test(said), 'the hub\'s fields reach the question')
  })
}
try { for (const width of [1440, 390]) for (const theme of ['light', 'dark']) await walk(width, theme) } finally { await browser.close() }
console.log(failed.length ? `${failed.length} FAILED` : 'ALL OK')
process.exitCode = failed.length ? 1 : 0
