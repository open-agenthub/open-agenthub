// See README.md. Takes about half a minute.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { chromium } from 'playwright'

const dist = path.resolve(process.argv[2])
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }
const answers = {
  '/api/sessions': [{ id: 's1', title: 'Shop checkout', phase: 'Running', mode: 'Interactive', createdAt: '2027-01-01T10:00:00Z' }],
  '/api/sessions/shared': [], '/api/projects': [], '/api/session-organization/order': [], '/api/needs-you': { decisions: [], approvals: [] },
  '/api/me/onboarding': { version: 1, done: [], demoSessionIds: [], dismissed: true }, '/api/admin/access': { isAdmin: false }
}
let failed = 0
const check = (ok, what) => { if (!ok) failed++; console.log(ok ? 'ok   ' : 'WRONG', what) }

async function scenario(browser, run) {
  const state = { respond: null, providerDown: false, signIns: 0, asked: [] }
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost'), origin = 'http://localhost:' + server.address().port
    const json = (body, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
    if (url.pathname === '/api/config') return json({ authMode: 'oidc', authority: origin + '/idp', clientId: 'hub', scope: 'openid' })
    if (url.pathname.startsWith('/idp/.well-known')) return state.providerDown ? json({}, 503)
      : json({ issuer: origin + '/idp', authorization_endpoint: origin + '/idp/authorize', token_endpoint: origin + '/idp/token' })
    if (url.pathname === '/idp/token') return json({ error: 'invalid_grant' }, 400)
    if (url.pathname === '/idp/authorize') { state.signIns++; response.setHeader('content-type', 'text/html'); return response.end('<h1>Sign-in provider</h1>') }
    if (url.pathname.startsWith('/api/')) {
      state.asked.push(url.pathname)
      const status = await state.respond?.(url.pathname, state.asked.filter(asked => asked === url.pathname).length) ?? 200
      return json(status === 200 ? answers[url.pathname] ?? {} : {}, status)
    }
    const file = path.join(dist, path.normalize(url.pathname)), found = fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(dist, 'index.html')
    response.setHeader('content-type', types[path.extname(found)] || 'application/octet-stream')
    fs.createReadStream(found).pipe(response)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://localhost:' + server.address().port
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  await context.addInitScript(([key, user]) => localStorage.setItem(key, user), ['oidc.user:' + origin + '/idp:hub', JSON.stringify({
    access_token: 'token', token_type: 'Bearer', scope: 'openid', expires_at: Math.floor(Date.now() / 1000) + 3600,
    profile: { iss: origin + '/idp', sub: 'alice', preferred_username: 'alice' } })])
  const page = await context.newPage()
  await run({ page, state, origin })
  await context.close(); server.closeAllConnections(); server.close()
}
const shown = page => page.getByText('Shop checkout').first().waitFor({ timeout: 8000 }).then(() => true, () => false)
const comeBack = page => page.evaluate(() => { dispatchEvent(new Event('offline')); dispatchEvent(new Event('online')) })

const browser = await chromium.launch()
for (const late of ['/api/sessions', '/api/projects']) await scenario(browser, async ({ page, state, origin }) => {
  let refuse
  const old = new Promise(resolve => { refuse = () => resolve(401) })
  state.respond = (url, count) => url === late && count === 1 ? old : 200
  await page.goto(origin + '/')
  await wait(1000)
  await comeBack(page)
  const before = await shown(page)
  refuse()
  await wait(2500)
  const still = page.url().startsWith(origin + '/idp') ? false : await shown(page)
  const notice = await page.locator('[data-load-problem]').count().catch(() => 0)
  const asked = state.asked.length
  await wait(6000)
  check(before && still && state.signIns === 0 && notice === 0 && state.asked.length > asked, `a late refusal of ${late}: left the page ${state.signIns} times`)
})
await scenario(browser, async ({ page, state, origin }) => {
  await page.goto(origin + '/s/s1')
  await wait(1500)
  state.respond = () => 401
  await wait(7000)
  check(page.url().includes('/idp/authorize') && state.signIns === 1, `an expired sign-in: left the page ${state.signIns} times`)
})
await scenario(browser, async ({ page, state, origin }) => {
  await page.goto(origin + '/')
  await shown(page)
  state.providerDown = true
  state.respond = () => 401
  await wait(7000)
  const text = await page.locator('[data-load-problem] span').textContent().catch(() => '')
  state.providerDown = false
  await page.locator('[data-load-again]').click().catch(() => {})
  await wait(1500)
  check(/sign-in has expired/.test(text) && state.signIns === 1, `the provider was not reachable: notice "${text}", left the page ${state.signIns} times after the click`)
})
await browser.close()
console.log(failed ? failed + ' wrong' : 'PASS')
process.exit(failed ? 1 : 0)
