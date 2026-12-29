// A secret asked for by the agent and entered in its conversation (#827). The asking side is the pod's
// own code (agent-runtime/sessions) with the session's callback token against the real backend; the
// answering side is a real page. Values are compared as hashes and never printed.
// Run: UI=https://<host> ID=<alice's running session with a pod> OUT=<dir> KUBECTL=… KUBECONFIG=… API=<rig>/api.mjs
//      BACKEND_LOG=<file> PLAYWRIGHT_FROM=<file next to node_modules> node secret-card.mjs
// No kubelet runs, so the stored bytes are read from the session's Kubernetes secrets, not from a pod.
import { createRequire } from 'node:module'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { SessionsBackendClient } from '../../agent-runtime/sessions/client.mjs'
import { requestSecret } from '../../agent-runtime/sessions/secret-request.mjs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, ID, OUT, KUBECTL, KUBECONFIG, API, BACKEND_LOG } = process.env
mkdirSync(OUT, { recursive: true })
let failed = 0
const check = (ok, text) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', text) }
const sha = text => createHash('sha256').update(text).digest('hex')
const kube = (...args) => JSON.parse(execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG, '-n', 'agenthub-sessions', ...args, '-o', 'json'], { encoding: 'utf8' }))
const api = (user, method, path, body) => { const out = execFileSync('node', [API, user, method, path, ...(body ? [JSON.stringify(body)] : [])], { encoding: 'utf8', env: { ...process.env, MAX: '400000' } }), at = out.indexOf(' '); return { status: Number(out.slice(0, at)), text: out.slice(at + 1).trim() } }
const token = kube('get', 'pods').items.find(p => p.metadata.name.includes(ID)).spec.containers.flatMap(c => c.env || []).find(e => e.name === 'AGENTHUB_CALLBACK_TOKEN').value
const agent = new SessionsBackendClient({ AGENTHUB_CALLBACK_URL: `http://127.0.0.1:8080/internal/sessions/${ID}`, AGENTHUB_CALLBACK_TOKEN: token, AGENTHUB_SESSION_ID: ID })
// `exists`: the file would be mounted by the kubelet.
const ask = input => requestSecret(agent, { waitMinutes: 3, ...input }, { env: {}, exists: () => true, pollMs: 500 })
const run = randomBytes(3).toString('hex').toUpperCase(), marker = `proof-${randomBytes(12).toString('hex')}`
const ENV = `PROOF_KEY_${run}`, FILE = `proof-${run.toLowerCase()}.pem`
// CRLF and a last line break: what a field that is not made for files loses.
const PEM = `-----BEGIN PROOF-----\r\n${marker}-a\r\n${marker}-b\r\n-----END PROOF-----\r\n`
const PURPOSE = 'To read the exchange rates for the price table. A key with read access is enough.'

const browser = await chromium.launch()
async function open(width, theme, user = 'alice', height) {
  const phone = width < 500
  const context = await browser.newContext({ viewport: { width, height: height || (phone ? 844 : 900) }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage(), seen = { requests: [], responses: [], console: [] }
  page.setDefaultTimeout(9000)
  page.on('pageerror', error => check(false, `page error ${width}: ${error}`))
  page.on('console', m => seen.console.push(m.text()))
  page.on('request', r => seen.requests.push({ url: r.url(), body: r.postData() || '' }))
  page.on('response', async r => { if (r.url().includes('/api/')) seen.responses.push(await r.text().catch(() => '')) })
  page.on('websocket', ws => { ws.on('framesent', f => seen.requests.push({ url: 'ws', body: String(f.payload) })); ws.on('framereceived', f => seen.responses.push(String(f.payload))) })
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: `Sign in as ${user}` }).click()
  await page.waitForSelector('.shell')
  await page.goto(`${UI}/s/${ID}`)
  await page.waitForSelector('nav.tabs [data-view="chat"]')
  return { page, seen, context, phone }
}
const card = name => `[data-secret-request]:has(code:text-is("${name}"))`
const measure = page => page.evaluate(() => {
  const box = document.querySelector('[data-secret-card]'), inside = [...box.querySelectorAll('button, input, textarea, a')].filter(e => e.getClientRects().length)
  return { sideways: document.scrollingElement.scrollWidth > innerWidth, wide: inside.filter(e => e.getBoundingClientRect().right > innerWidth).length,
    low: inside.filter(e => e.getBoundingClientRect().height < 43.5).map(e => e.textContent.trim() || e.tagName), font: Math.min(...[...box.querySelectorAll('input:not([type=file]), textarea')].map(e => parseFloat(getComputedStyle(e).fontSize))) }
})

// 1. Looks: one at a time, both widths and themes.
const first = ask({ name: ENV, delivery: 'env', purpose: PURPOSE })
for (const [width, theme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark'], [320, 'light']]) {
  const { page, context, phone } = await open(width, theme)
  await page.waitForSelector(card(ENV))
  await page.waitForTimeout(500)
  const m = await measure(page)
  check(!m.sideways && !m.wide && (!phone || (!m.low.length && m.font >= 16)), `${width} ${theme}: nothing cut, touch sizes ${JSON.stringify(m)}`)
  check(await page.locator('[data-secret-card]').evaluate(e => e.closest('.chat-side') !== null), `${width} ${theme}: the card is in the conversation`)
  await page.screenshot({ path: `${OUT}/env-${width}-${theme}.png` })
  if (phone) {
    await page.locator('nav.tabs [data-view="files"]').tap()
    check(await page.locator('[data-chat-waiting]').isVisible() && (await page.locator('nav.tabs [data-view="chat"]').getAttribute('aria-label')).includes('asks for a secret'), `${width} ${theme}: behind a pane, Chat carries the mark`)
    await page.locator('nav.tabs [data-view="files"]').tap()
    // About what a phone keyboard leaves.
    await page.setViewportSize({ width, height: 480 })
    await page.locator(`${card(ENV)} [data-secret-request-value]`).tap()
    // A headless browser has no such keyboard; the app sets this mark when the visible part shrinks.
    await page.evaluate(() => document.documentElement.setAttribute('data-keyboard-open', ''))
    await page.waitForTimeout(300)
    check(await page.locator(`${card(ENV)} [data-secret-request-save]`).evaluate(e => { const r = e.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === e }), `${width} ${theme}: and so can the button`)
    check(await page.locator(`${card(ENV)} [data-secret-request-value]`).evaluate(e => { const r = e.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === e }), `${width} ${theme}: the field can be reached with the keyboard open`)
    await page.screenshot({ path: `${OUT}/keyboard-${width}-${theme}.png` })
  }
  await context.close()
}

// 2. A variable, answered with the keyboard alone.
const nowhere = async (seen, page, text, label) => {
  const parts = text.split(/\r?\n/).filter(line => line.includes('proof-'))
  const has = value => parts.some(part => String(value).includes(part))
  const carriers = seen.requests.filter(r => has(r.body) || has(r.url)).map(r => new URL(r.url === 'ws' ? 'ws://terminal' : r.url).pathname)
  check(carriers.length === 1 && /^\/api\/secret-requests\/[^/]+\/provide$/.test(carriers[0]), `${label}: only the answering call carries the value ${JSON.stringify(carriers)}`)
  check(!seen.responses.some(has) && !seen.console.some(has), `${label}: in no response, terminal frame or console line`)
  check(!has(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.documentElement.outerHTML, [...document.querySelectorAll('input, textarea')].map(e => e.value)]))), `${label}: not in the page, a field or browser storage`)
  check(!has(readFileSync(BACKEND_LOG, 'utf8')), `${label}: not in the backend's log`)
  check(!has(api('alice', 'GET', `/api/sessions/${ID}/conversation`).text) && !has(api('alice', 'GET', '/api/sessions').text) && !has(api('alice', 'GET', '/api/secrets').text), `${label}: not in the conversation, the session or the list of secrets`)
}
{
  const { page, seen, context } = await open(1440, 'light')
  const draft = page.locator('[data-workspace-composer] textarea')
  await page.waitForSelector(card(ENV))
  await page.locator(`${card(ENV)} [data-secret-request-value]`).focus()
  await page.keyboard.type(`${marker}-env`)
  check(await page.locator(`${card(ENV)} [data-secret-request-value]`).getAttribute('type') === 'password', 'the entry is masked')
  await page.keyboard.press('Enter')
  await page.waitForSelector('[data-secret-outcome]')
  check(await page.evaluate(() => document.activeElement?.hasAttribute('data-secret-outcome')), 'Enter sends it, the focus goes to the result')
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${OUT}/given-1440-light.png` })
  const answer = await first
  check(answer.status === 'provided' && !JSON.stringify(answer).includes(marker), `the agent's call returns ${JSON.stringify(answer).slice(0, 160)}`)
  check(sha(Buffer.from(kube('get', 'secret', `sessionenv-${ID}`).data[ENV] || '', 'base64')) === sha(`${marker}-env`), 'the stored variable is the entry, byte for byte')
  if (await draft.count()) check(await draft.inputValue() === '', 'the message field stayed empty')
  await nowhere(seen, page, `${marker}-env`, 'variable')
  await context.close()
}

// 3. A file with Windows line breaks, pasted; then a refusal.
{
  const second = ask({ name: FILE, delivery: 'file', purpose: 'To sign in to the build server.' })
  const { page, seen, context } = await open(1440, 'dark')
  const field = page.locator(`${card(FILE)} [data-secret-request-value]`)
  await field.waitFor()
  await page.evaluate(text => navigator.clipboard.writeText(text), PEM)
  await field.focus()
  await page.keyboard.press('Control+V')
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${OUT}/file-1440-dark.png` })
  await page.locator(`${card(FILE)} [data-secret-request-save]`).click()
  await page.waitForSelector('[data-secret-outcome]')
  const answer = await second
  check(answer.status === 'provided', `the agent's call for the file returns ${answer.status}`)
  check(sha(Buffer.from(kube('get', 'secret', `sessionsecrets-${ID}`).data[FILE] || '', 'base64')) === sha(PEM), 'the stored file is the paste, with its CRLF, byte for byte')
  await nowhere(seen, page, PEM, 'file')
  await context.close()
  const third = ask({ name: `NO_${run}`, delivery: 'env' })
  const phone = await open(390, 'light')
  await phone.page.locator(`${card(`NO_${run}`)} [data-secret-request-refuse]`).tap()
  await phone.page.waitForSelector(card(`NO_${run}`), { state: 'detached' })
  check((await third).status === 'not provided', 'a refusal reaches the agent as "not provided"')
  await phone.context.close()
}

// 4. A stored secret is offered; someone else can neither see nor answer the request.
{
  const other = JSON.parse(api('alice', 'POST', '/api/secrets', { name: `HAVE_${run}`, delivery: 'env', value: `${marker}-have` }).text)
  const asked = ask({ name: `HAVE_${run}`, delivery: 'env', purpose: 'To send the report.' })
  const { page, context } = await open(390, 'light')
  await page.waitForSelector(`${card(`HAVE_${run}`)} [data-secret-request-stored]`)
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${OUT}/stored-390-light.png` })
  const id = await page.locator('[data-secret-request]').getAttribute('data-secret-request')
  const listed = api('bob', 'GET', `/api/secret-requests?sessionId=${ID}`), taken = api('bob', 'POST', `/api/secret-requests/${id}/provide`, { secret: { name: 'X', delivery: 'env', value: 'nothing-real' } }), refused = api('bob', 'POST', `/api/secret-requests/${id}/refuse`)
  check(listed.text === '[]' && taken.status === 404 && refused.status === 404, `another person gets ${listed.text}, ${taken.status}, ${refused.status}`)
  await page.locator('[data-secret-request-stored]').tap()
  await page.waitForSelector('[data-secret-outcome]')
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${OUT}/given-390-light.png` })
  check((await asked).status === 'provided', 'the stored one is given without typing it')
  await context.close()
  // A viewer: the page is the real one, the role is edited into the session list; sharing needs a licence.
  const waiting = ask({ name: `VIEW_${run}`, delivery: 'env', waitMinutes: 0.4 })
  const viewer = await browser.newContext({ viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true })
  const v = await viewer.newPage()
  await v.route(url => url.pathname === '/api/sessions', async route => { const a = await route.fetch(); await route.fulfill({ response: a, json: (await a.json()).map(s => s.id === ID ? { ...s, accessRole: 'Viewer', sharedBy: 'bob' } : s) }) })
  await v.goto(UI); await v.getByRole('button', { name: 'Sign in' }).click(); await v.getByRole('link', { name: 'Sign in as alice' }).click()
  await v.waitForSelector('.shell'); await v.goto(`${UI}/s/${ID}`); await v.waitForSelector('nav.tabs [data-view="chat"]'); await v.waitForTimeout(1500)
  check(!await v.locator('[data-secret-card]').count(), 'a viewer has no card')
  check((await waiting).status === 'not provided', 'an unanswered request ends for the agent')
  await viewer.close()
  void other
}
for (const s of JSON.parse(api('alice', 'GET', '/api/secrets').text).filter(s => s.name.toUpperCase().includes(run))) api('alice', 'DELETE', `/api/secrets/${s.id}`)
await browser.close()
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exitCode = failed ? 1 : 0
