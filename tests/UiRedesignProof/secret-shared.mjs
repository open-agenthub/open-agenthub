// A secret request in a shared session (#827): the collaborator enters it, the owner and a viewer watch.
// Three people sign in for real and the shares are made through the hub, so it needs a hub whose licence
// includes sharing. The asking side is the pod's own code, as in secret-card.mjs. Values are compared as
// hashes and never printed.
// Run: UI=https://<host> ID=<alice's running session with a pod, not shared yet> OUT=<dir> KUBECTL=… KUBECONFIG=…
//      API=<rig>/api.mjs BACKEND_LOG=<file> PLAYWRIGHT_FROM=<file next to node_modules> node secret-shared.mjs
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
const sha = value => createHash('sha256').update(value).digest('hex')
const kube = (...args) => JSON.parse(execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG, '-n', 'agenthub-sessions', ...args, '-o', 'json'], { encoding: 'utf8' }))
const api = (user, method, path, body) => { const out = execFileSync('node', [API, user, method, path, ...(body ? [JSON.stringify(body)] : [])], { encoding: 'utf8', env: { ...process.env, MAX: '400000' } }), at = out.indexOf(' '), text = out.slice(at + 1).trim(); let json; try { json = JSON.parse(text) } catch { /* a sentence or nothing */ } return { status: Number(out.slice(0, at)), text, json } }
const token = kube('get', 'pods').items.find(p => p.metadata.name.includes(ID)).spec.containers.flatMap(c => c.env || []).find(e => e.name === 'AGENTHUB_CALLBACK_TOKEN').value
const agent = new SessionsBackendClient({ AGENTHUB_CALLBACK_URL: `http://127.0.0.1:8080/internal/sessions/${ID}`, AGENTHUB_CALLBACK_TOKEN: token, AGENTHUB_SESSION_ID: ID })
const ask = input => requestSecret(agent, { waitMinutes: 4, ...input }, { env: {}, exists: () => true, pollMs: 500 })
const run = randomBytes(3).toString('hex').toUpperCase(), marker = `proof-${randomBytes(12).toString('hex')}`
const NAME = `RATES_KEY_${run}`, PURPOSE = 'To read the exchange rates for the price table.'
const open = user => api(user, 'GET', `/api/secret-requests?sessionId=${ID}`)
const waiting = user => [...api(user, 'GET', '/api/sessions').json, ...api(user, 'GET', '/api/sessions/shared').json].find(s => s.id === ID)?.questionPending
const stored = id => { for (const s of kube('get', 'secrets').items) for (const [key, value] of Object.entries(s.data || {})) if (key.includes(id)) return sha(Buffer.from(value, 'base64')) }

const browser = await chromium.launch()
async function visit(user, width, theme = 'light') {
  const phone = width < 500
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage(), seen = { sent: [], got: [] }
  page.setDefaultTimeout(12000)
  page.on('pageerror', error => check(false, `${user} ${width}: page error ${error}`))
  page.on('console', m => seen.got.push(m.text()))
  page.on('request', r => seen.sent.push({ url: r.url(), body: r.postData() || '' }))
  page.on('response', async r => { if (r.url().includes('/api/')) seen.got.push(await r.text().catch(() => '')) })
  page.on('websocket', ws => { ws.on('framesent', f => seen.sent.push({ url: 'ws', body: String(f.payload) })); ws.on('framereceived', f => seen.got.push(String(f.payload))) })
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: `Sign in as ${user}` }).click()
  await page.waitForSelector('.shell')
  await page.goto(`${UI}/s/${ID}`)
  await page.waitForSelector('nav.tabs [data-view="chat"]')
  return { user, page, seen, context, shot: name => page.screenshot({ path: `${OUT}/${name}-${width}-${theme}.png` }) }
}
const fits = page => page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth && [...document.querySelectorAll('[data-secret-card] :is(button, input, p, div)')].every(e => e.getBoundingClientRect().right <= innerWidth + 1))
const mark = async page => (await page.locator(`[data-session-row="${ID}"] [data-session-line]`).first().textContent()).trim()

// The owner has a secret of that name for something else. Nobody else may learn of it or change it.
const mine = api('alice', 'POST', '/api/secrets', { name: NAME, delivery: 'env', value: `${marker}-owners`, description: 'for something else' }).json
const pending = ask({ name: NAME, delivery: 'env', purpose: PURPOSE })
await new Promise(resolve => setTimeout(resolve, 1500))
const id = open('alice').json.find(r => r.name === NAME).id
const value = body => ({ secret: { name: NAME, delivery: 'env', value: 'nothing-real', ...body } })

// 1. Before sharing, then shared: who is told what, asked directly.
check(open('bob').text === '[]' && api('bob', 'POST', `/api/secret-requests/${id}/provide`, value()).status === 404 && api('bob', 'GET', `/api/secret-requests/history?sessionId=${ID}`).status === 404, 'not shared: bob is told nothing')
check([api('alice', 'POST', `/api/ee/sessions/${ID}/shares/users`, { recipient: 'bob', role: 'Collaborator' }), api('alice', 'POST', `/api/ee/sessions/${ID}/shares/users`, { recipient: 'carol', role: 'Viewer' })].every(r => r.status < 300), 'alice shares it: bob as Collaborator, carol as Viewer')
check(open('bob').json[0]?.canAnswer === true && open('carol').json[0]?.canAnswer === false, 'bob may answer, carol may not')
check(api('carol', 'POST', `/api/secret-requests/${id}/provide`, value()).status === 403 && api('carol', 'POST', `/api/secret-requests/${id}/refuse`).status === 403, 'carol’s answer and refusal get 403')
check(api('bob', 'POST', `/api/secret-requests/${id}/provide`, { secretId: mine.id }).status === 403 && api('bob', 'POST', `/api/secret-requests/${id}/provide`, value({ id: mine.id })).status === 403, 'bob cannot use or replace alice’s stored secret, even knowing its id')
check(api('bob', 'GET', '/api/secret-requests').text === '[]' && !api('bob', 'GET', '/api/secrets').text.includes(NAME), 'bob’s own Settings list neither the request nor alice’s secret')

// 2. What each of them sees.
const alice = await visit('alice', 1440), bob = await visit('bob', 1440, 'dark'), carol = await visit('carol', 1440)
for (const who of [alice, bob, carol]) { await who.page.waitForSelector('[data-secret-request]'); await who.page.waitForTimeout(600) }
check(waiting('alice') === true && await mark(alice.page) === 'Your turn', `alice has the session open and it still waits: "${await mark(alice.page)}"`)
check(await bob.page.locator('[data-secret-request-value]').count() === 1 && !await bob.page.locator('[data-secret-request-stored], [data-secret-request-add]').count(), 'bob has the field, and no offer of a stored secret or Settings')
check((await carol.page.locator('[data-secret-request]').textContent()).includes('alice or a collaborator can enter it') && !await carol.page.locator('[data-secret-card] :is(input, textarea, button, a)').count(), 'carol reads who can enter it and has nothing to press')
for (const [who, name] of [[alice, 'owner'], [bob, 'collaborator'], [carol, 'viewer']]) { check(await fits(who.page), `${name}: nothing is cut`); await who.shot(name) }
for (const [user, name] of [['bob', 'collaborator'], ['carol', 'viewer']]) for (const [width, theme] of [[390, 'light'], [390, 'dark'], [320, 'light']]) {
  const small = await visit(user, width, theme)
  await small.page.waitForSelector('[data-secret-request]'); await small.page.waitForTimeout(400)
  check(await fits(small.page), `${name} ${width} ${theme}: nothing is cut`)
  await small.shot(name); await small.context.close()
}

// 3. bob enters it while alice is typing one herself.
await alice.page.locator('[data-secret-request-value]').fill('half typed')
await bob.page.locator('[data-secret-request-value]').focus()
await bob.page.keyboard.type(`${marker}-bobs`)
await bob.page.keyboard.press('Enter')
await bob.page.waitForSelector('[data-secret-outcome]')
const answer = await pending
check(answer.status === 'provided' && !JSON.stringify(answer).includes(marker), `the agent's call returns ${JSON.stringify(answer).slice(0, 140)}`)
check(sha(Buffer.from(kube('get', 'secret', `sessionenv-${ID}`).data[NAME] || '', 'base64')) === sha(`${marker}-bobs`), 'the session has bob’s value, byte for byte')
const secrets = api('alice', 'GET', '/api/secrets').json.filter(s => s.name === NAME), theirs = secrets.find(s => s.id !== mine.id)
check(secrets.length === 2 && stored(mine.id) === sha(`${marker}-owners`) && secrets.find(s => s.id === mine.id).description === 'for something else', 'alice’s own secret of that name is unchanged')
check(theirs?.description === `Entered by bob — ${PURPOSE}` && stored(theirs.id) === sha(`${marker}-bobs`), `bob’s is a second one in alice’s store: "${theirs?.description}"`)
check(!api('bob', 'GET', '/api/secrets').text.includes(NAME), 'and not in bob’s')
for (const who of [alice, carol]) {
  await who.page.waitForSelector('[data-secret-outcome]')
  check((await who.page.locator('[data-secret-outcome]').textContent()).includes(`bob entered the secret ${NAME}`), `${who.user} is told that bob entered it`)
}
check((await alice.page.locator('[data-secret-outcome]').textContent()).includes('What you typed was not saved'), 'and alice that her own entry was not saved')
check(!await bob.page.locator('[data-secret-restart]').count(), 'bob is not offered the restart, which is alice’s')
for (const [who, name] of [[alice, 'owner'], [bob, 'collaborator'], [carol, 'viewer']]) await who.shot(`${name}-after`)
for (const user of ['alice', 'bob', 'carol']) {
  const record = api(user, 'GET', `/api/secret-requests/history?sessionId=${ID}`).json.find(r => r.id === id)
  check(record.status === 'provided' && record.answeredBy === 'bob' && Boolean(record.resolvedAt), `${user} reads in the record: ${record.answeredBy}, ${record.status}`)
}
check(waiting('alice') === false, 'the session no longer waits')

// 4. Where the value is not.
const has = text => String(text).includes(marker)
const carriers = [alice, bob, carol].flatMap(who => who.seen.sent.filter(r => has(r.body) || has(r.url)).map(r => `${who.user} ${r.url === 'ws' ? 'ws' : new URL(r.url).pathname.replace(id, '<id>')}`))
check(JSON.stringify(carriers) === JSON.stringify(['bob /api/secret-requests/<id>/provide']), `only bob’s answer carries it ${JSON.stringify(carriers)}`)
check(![alice, bob, carol].some(who => who.seen.got.some(has)), 'nobody’s page received it')
for (const who of [alice, bob, carol]) check(!has(await who.page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.documentElement.outerHTML, [...document.querySelectorAll('input, textarea')].map(e => e.value)]))), `${who.user}: not in the page or browser storage`)
check(!has(readFileSync(BACKEND_LOG, 'utf8')) && !has(api('carol', 'GET', `/api/sessions/${ID}/conversation`).text) && !has(api('alice', 'GET', `/api/sessions/${ID}/conversation`).text), 'not in the hub’s log or the conversation')

// 5. A refusal by bob, and access that ends.
const second = ask({ name: `NO_${run}`, delivery: 'env' })
await bob.page.waitForSelector(`[data-secret-request]:has(code:text-is("NO_${run}"))`)
await bob.page.locator('[data-secret-request-refuse]').click()
check((await second).status === 'not provided' && open('alice').text === '[]', 'bob’s refusal reaches the agent as "not provided"')
await alice.page.waitForFunction(name => document.querySelector('[data-secret-outcome]')?.textContent.includes(`refused the secret ${name}`), `NO_${run}`)
check(true, 'alice is told that bob refused it')
const third = ask({ name: `LAST_${run}`, delivery: 'env', waitMinutes: 0.3 })
await new Promise(resolve => setTimeout(resolve, 1500))
const last = open('alice').json[0].id
for (const user of ['bob', 'carol']) api('alice', 'DELETE', `/api/ee/sessions/${ID}/shares/users/${user}`)
check(open('bob').text === '[]' && api('bob', 'POST', `/api/secret-requests/${last}/provide`, value()).status === 404, 'after the share is revoked, bob is told nothing again')
await third
for (const s of api('alice', 'GET', '/api/secrets').json.filter(s => s.name.includes(run))) api('alice', 'DELETE', `/api/secrets/${s.id}`)
await browser.close()
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exitCode = failed ? 1 : 0
