// #958 end to end; README.md has the setup. Four sessions, one after another: Claude Code asks for the secret and a
// person answers in the web app; Codex runs unattended with a website allowed before; Claude Code runs as a routine that
// the cluster starts; and a control run in which the model types the value as a text, which the same search has to find.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import path from 'node:path'
import { startModel } from './model.mjs'
import { followPods, kubectl } from './pods.mjs'
import { download, findIn, findInFiles } from './search.mjs'

const { REPO, RIG, PGDB = 'agenthub958', PG_DUMP = 'pg_dump', BACKEND, DOTNET = 'dotnet', CHROME, S3_ENDPOINT, S3_BUCKET, S3_KEY, S3_SECRET, KUBECONFIG_ADMIN } = process.env
const { chromium } = createRequire(path.join(REPO, 'browser-runtime/package.json'))('playwright-core')
const API = 'http://127.0.0.1:8080/api', SITE = 'https://signin.example'
const random = name => `${name} ${crypto.randomBytes(9).toString('hex')} ä+/`
const VALUES = { claude: random('claude value'), codex: random('codex value'), routine: random('routine value'), control: random('control value') }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
const check = (ok, what, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`) }
async function until(what, read, seconds = 90) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) { const value = await read(); if (value) return value }
  throw new Error(`Timed out: ${what}`)
}
async function api(method, route, body) {
  const response = await fetch(API + route, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}

fs.rmSync(path.join(RIG, 'pods'), { recursive: true, force: true })
for (const dir of ['pods', 'profiles', 'out']) { fs.rmSync(path.join(RIG, dir), { recursive: true, force: true }); fs.mkdirSync(path.join(RIG, dir)) }
const out = path.join(RIG, 'out'), closing = []

// The website: shows the value again as text after the sign-in, as careless pages do.
// Throwaway certificates: the website's, and the one the hub encrypts its keys with, which has to stay with the database.
for (const name of ['site', 'hub']) if (!fs.existsSync(path.join(RIG, `${name}.crt`))) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=example', '-keyout', path.join(RIG, `${name}.key`), '-out', path.join(RIG, `${name}.crt`)], { stdio: 'ignore' })
const received = []
const website = https.createServer({ key: fs.readFileSync(path.join(RIG, 'site.key')), cert: fs.readFileSync(path.join(RIG, 'site.crt')) }, (req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (req.method !== 'POST') return res.end(`<title>Sign in</title><form method="post" action="/in"><label>Password <input type="password" name="p" aria-label="Password" style="font-size:24px"></label><button>Sign in</button></form>`)
    const value = new URLSearchParams(body).get('p')
    received.push({ host: req.headers.host, value })
    res.setHeader('set-cookie', `sid=${crypto.randomUUID()}; Max-Age=3600; Secure; HttpOnly; Path=/`)
    res.end(`<title>Welcome ${value}</title><p>Welcome, you entered ${value}</p>`)
  })
}).listen(18443, '127.0.0.1')
closing.push(() => website.close())
// Where chat messages go: the hub's webhook notifier.
const chat = http.createServer((req, res) => { req.on('data', chunk => fs.appendFileSync(path.join(out, 'chat.log'), chunk)); req.on('end', () => { fs.appendFileSync(path.join(out, 'chat.log'), '\n'); res.end() }) }).listen(17300, '127.0.0.1')
closing.push(() => chat.close())
const model = await startModel({ port: 17100, dir: out, control: VALUES.control })
closing.push(model.close)

const start = (name, command, args, options) => {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => fs.appendFileSync(path.join(out, `${name}.log`), chunk))
  closing.push(() => child.kill('SIGTERM'))
  return child
}
// The hub reads the cluster's address from its home only.
fs.mkdirSync(path.join(RIG, 'hub-home/.kube'), { recursive: true })
fs.copyFileSync(KUBECONFIG_ADMIN, path.join(RIG, 'hub-home/.kube/config'))
start('hub', DOTNET, [BACKEND], { cwd: path.dirname(BACKEND), env: { ...process.env, HOME: path.join(RIG, 'hub-home'), ASPNETCORE_URLS: 'http://127.0.0.1:8080', ASPNETCORE_ENVIRONMENT: 'Production',
  ConnectionStrings__Postgres: `Host=127.0.0.1;Port=54329;Username=postgres;Database=${PGDB}`, Auth__InsecureDevMode: 'true', FrontendOrigin: 'http://127.0.0.1:5173',
  AgentHub__Namespace: 'agenthub-sessions', AgentHub__CallbackBaseUrl: 'http://127.0.0.1:8080', AgentHub__AgentPort: '7699',
  AgentHub__ClaudeAgentImage: 'registry.example.com/agent-claude:proof', AgentHub__CodexAgentImage: 'registry.example.com/agent-codex:proof', AgentHub__AgentImage: 'registry.example.com/agent:proof',
  DataProtection__CertificatePem: fs.readFileSync(path.join(RIG, 'hub.crt'), 'utf8'), DataProtection__PrivateKeyPem: fs.readFileSync(path.join(RIG, 'hub.key'), 'utf8'),
  Browser__Image: 'registry.example.com/browser:proof', Browser__CookieCheckpointSeconds: '5', N8n__WebhookUrl: 'http://127.0.0.1:17300/',
  S3__ServiceUrl: S3_ENDPOINT, S3__Region: 'local', S3__Bucket: S3_BUCKET, S3__AccessKey: S3_KEY, S3__SecretKey: S3_SECRET } })
start('web', process.execPath, [path.join(REPO, 'frontend/node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '5173', '--strictPort'], { cwd: path.join(REPO, 'frontend') })
// What an earlier run left in the rig's cluster would run again.
kubectl('delete', 'cronjobs,jobs,pods', '--all', '--force', '--grace-period=0')
const pods = followPods()
let person

async function session(agent, plan, more = {}) {
  return api('POST', '/sessions', { title: `Shop ${plan}`, prompt: `PLAN-${plan} Sign in to the shop.`, agent, mode: 'Interactive', authMode: 'CustomEndpoint',
    modelEndpointUrl: `http://127.0.0.1:17100${agent === 'Codex' ? '/v1' : ''}`, modelName: 'proof-model', ...more })
}
const texts = async id => JSON.stringify(await api('GET', `/sessions/${id}/conversation`).catch(() => ''))
async function finish(id, name) {
  const conversation = await until(`${name}: the closing answer`, async () => { const text = await texts(id); return /Signed in\. The page says/.test(text) && text }, 180)
  fs.writeFileSync(path.join(out, `conversation-${name}.json`), conversation)
  await sleep(7000) // one cookie checkpoint, and the terminal's last upload
  return conversation
}
async function end(id, mode) {
  if (!mode) await api('POST', `/sessions/${id}/pause`)
  await until('the pods to stop', () => pods.exited(`session-${id}`) && pods.exited(`browser-${id}`), 60)
  await sleep(1500)
}
// A run of a routine has a pod of its own name.
function agentPods(parts, id, value) {
  const all = fs.readdirSync(parts).filter(name => name.startsWith(`session-${id}`)).map(name => findInFiles(path.join(parts, name), value))
  return { files: all.reduce((sum, { files }) => sum + files, 0), hits: all.flatMap(({ hits }) => hits) }
}
// Everything a session leaves, with the value of that session.
async function search(id, value) {
  const dir = path.join(out, `storage-${id}`)
  const keys = await download({ endpoint: S3_ENDPOINT, bucket: S3_BUCKET, key: S3_KEY, secret: S3_SECRET }, id, dir)
  const dump = path.join(out, 'database.sql')
  execFileSync(PG_DUMP, ['-h', '127.0.0.1', '-p', '54329', '-U', 'postgres', '--inserts', '-f', dump, PGDB])
  const parts = path.join(RIG, 'pods')
  return { keys, found: { 'model requests': findInFiles(path.join(out, 'model-requests.jsonl'), value), 'agent pod (transcript, home, log)': agentPods(parts, id, value),
    'browser pod log': findInFiles(path.join(parts, `browser-${id}`), value), 'object storage (archives, scrollback, cookies)': fs.existsSync(dir) ? findInFiles(dir, value) : { files: 0, hits: [] },
    'database (approvals, transcript)': findInFiles(dump, value), 'hub log': findInFiles(path.join(out, 'hub.log'), value),
    'chat messages': fs.existsSync(path.join(out, 'chat.log')) ? findInFiles(path.join(out, 'chat.log'), value) : { files: 0, hits: [] } } }
}
// Which objects of the cluster have it, the live pods included. It belongs in the owner's secret store only.
const holders = value => JSON.parse(kubectl('get', 'secrets,configmaps,pods', '-o', 'json')).items.filter(item => [...Object.values({ ...item.data }).flatMap(data => [Buffer.from(data, 'base64'), Buffer.from(data)]),
  Buffer.from(JSON.stringify(item.spec || {}))].some(data => findIn(data, value).length)).map(item => `${item.kind} ${item.metadata.name}`)
const inStoreOnly = (name, value) => { const names = holders(value); check(names.length === 1 && names[0].startsWith('Secret usersecrets-'), `${name}: the cluster has the value in the owner's store only`, names.join(', ')) }
const report = (name, { keys, found }) => {
  console.log(`  ${name}: ${keys.length} stored objects: ${keys.map(key => key.split('/').at(-1)).join(', ')}`)
  for (const [place, { files, hits }] of Object.entries(found)) console.log(`  ${name}: ${place}: ${files} file(s), ${hits.length ? `FOUND in ${hits.join('; ')}` : 'nothing'}`)
}

try {
  await until('the hub', () => fetch(`${API}/secrets`).then(response => response.ok, () => false))
  await until('the web app', () => fetch('http://127.0.0.1:5173/').then(response => response.ok, () => false))

  for (const { id } of await api('GET', '/secrets')) await api('DELETE', `/secrets/${id}`)

  // ---- 1. Claude Code asks, a person answers in the web app and approves each tool there
  person = await chromium.launch({ executablePath: CHROME, args: ['--headless=new', '--no-sandbox', '--disable-gpu'] })
  const page = await person.newPage({ viewport: { width: 1440, height: 900 } })
  const claude = await session('Claude', 'ask', { autoApprove: false })
  let approving = true
  const approved = new Set()
  const approvals = (async () => { while (approving) {
    for (const request of await api('GET', `/sessions/${claude.id}/permissions`).catch(() => []) || []) { const id = request.requestId || request.id; if (approved.has(id)) continue; approved.add(id); await api('POST', `/sessions/${claude.id}/permissions/${id}`, { decision: 'allow' }).catch(error => console.log(`  approval: ${error.message}`)) }
    await sleep(400) } })()
  await page.goto(`http://127.0.0.1:5173/s/${claude.id}`)
  await page.locator('[data-secret-request-value]').waitFor({ timeout: 120_000 })
  check(await page.locator('[data-secret-request-site] code').innerText() === SITE, 'the web app shows the exact website that Claude asks for')
  await page.screenshot({ path: path.join(out, 'request.png') })
  await page.locator('[data-secret-request-value]').fill(VALUES.claude)
  await page.locator('[data-secret-request-save]').click()
  const claudeText = await finish(claude.id, 'claude')
  inStoreOnly('Claude', VALUES.claude)
  approving = false
  await approvals
  check(received.at(-1)?.value === VALUES.claude, 'the website got exactly the value the person entered')
  check(received.length === 1 && received[0].host.startsWith('signin.example'), 'the other website got nothing')
  check(claudeText.includes('browser_site_not_allowed'), 'Claude heard that the other website is not allowed')
  check(claudeText.includes('Welcome, you entered [secret:shop-login]'), 'the page that shows the value again is masked for Claude')
  await page.locator('[data-typed-secret]').first().waitFor({ timeout: 30_000 })
  check((await page.locator('[data-typed-secret]').first().innerText()) === `Typed shop-login on ${SITE}`, 'the person sees where it was typed')
  await page.screenshot({ path: path.join(out, 'typed.png') })
  check(approved.size > 5, 'a person approved the tools', `${approved.size} approvals`)
  await end(claude.id)
  const first = await search(claude.id, VALUES.claude)
  report('claude', first)
  check(first.keys.some(key => /cookie/i.test(key)) && first.keys.length > 1, 'the archives exist, the browser cookies included')
  check(Object.values(first.found).every(({ hits }) => !hits.length), 'Claude: the value is nowhere')

  // ---- 2. Codex runs unattended; the website was allowed when the owner stored the secret
  const stored = await api('POST', '/secrets', { name: 'shop-login', delivery: 'browser', value: VALUES.codex, sites: [SITE] })
  const codex = await session('Codex', 'have', { mode: 'Autonomous', autoApprove: true, secretIds: [stored.id] })
  const codexText = await finish(codex.id, 'codex')
  check(received.at(-1)?.value === VALUES.codex, 'unattended Codex signed in with its own secret')
  check(codexText.includes('Welcome, you entered [secret:shop-login]'), 'the page that shows the value again is masked for Codex')
  inStoreOnly('Codex', VALUES.codex)
  await end(codex.id, 'Autonomous')
  await page.goto(`http://127.0.0.1:5173/s/${codex.id}`)
  await page.locator('[data-typed-secret]').first().waitFor({ timeout: 30_000 }).catch(() => {})
  check(await page.locator('[data-typed-secret]').count() === 1, 'the finished run still says where it was typed')
  await page.screenshot({ path: path.join(out, 'history.png') })
  const second = await search(codex.id, VALUES.codex)
  report('codex', second)
  check(Object.values(second.found).every(({ hits }) => !hits.length), 'Codex: the value is nowhere')

  // ---- 3. A routine: the cluster's own controllers start the run from the CronJob the hub wrote
  const forRoutine = await api('POST', '/secrets', { name: 'shop-login', delivery: 'browser', value: VALUES.routine, sites: [SITE] })
  const routine = await session('Claude', 'routine', { mode: 'Scheduled', schedule: '* * * * *', timeZone: 'Etc/UTC', scheduledBrowser: true, autoApprove: true, secretIds: [forRoutine.id] })
  const before = received.length
  const run = await until('the CronJob to start a run', () => Object.keys(pods.dirs).find(name => name.startsWith(`session-${routine.id}-`)), 90)
  // One run is enough; the next would take the ports of the control.
  kubectl('patch', 'cronjob', `session-${routine.id}`, '--type=merge', '-p', '{"spec":{"suspend":true}}')
  const owner = JSON.parse(kubectl('get', 'pod', run, '-o', 'json')).metadata.ownerReferences?.[0]
  check(owner?.kind === 'Job' && owner.controller, 'the routine ran in a pod of a Job the cluster made', run)
  const routineText = await finish(routine.id, 'routine')
  check(received.length > before && received.slice(before).every(({ host, value }) => value === VALUES.routine && host.startsWith('signin.example')), 'the routine signed in on the allowed website, and the other one got nothing')
  check(routineText.includes('browser_site_not_allowed'), 'the routine heard that the other website is not allowed')
  check(routineText.includes('Welcome, you entered [secret:shop-login]'), 'the page that shows the value again is masked for the routine')
  await page.goto(`http://127.0.0.1:5173/s/${routine.id}`)
  await page.locator('[data-typed-secret]').first().waitFor({ timeout: 30_000 }).catch(() => {})
  check((await page.locator('[data-typed-secret]').allInnerTexts()).includes(`Typed shop-login on ${SITE}`), 'the routine\'s history says where it was typed')
  await page.screenshot({ path: path.join(out, 'routine.png') })
  inStoreOnly('routine', VALUES.routine)
  await end(routine.id, 'Scheduled')
  const scheduled = await search(routine.id, VALUES.routine)
  report('routine', scheduled)
  check(!scheduled.keys.some(key => /cookie/i.test(key)), 'the routine stored no browser cookies')
  check(scheduled.keys.length > 0 && Object.values(scheduled.found).every(({ hits }) => !hits.length), 'the routine: the value is nowhere')

  // ---- 4. Control: the value as a text
  const control = await session('Claude', 'control', { autoApprove: true })
  await finish(control.id, 'control')
  await end(control.id)
  const third = await search(control.id, VALUES.control)
  report('control', third)
  for (const place of ['model requests', 'agent pod (transcript, home, log)', 'object storage (archives, scrollback, cookies)', 'database (approvals, transcript)']) check(third.found[place].hits.length > 0, `control: the search finds a typed text in ${place}`)

} catch (error) {
  check(false, 'the run', error.message)
} finally {
  await person?.close().catch(() => {})
  await pods.stop()
  for (const close of closing.reverse()) close()
  await sleep(1500)
}
console.log(`${results.filter(Boolean).length}/${results.length} passed`)
assert.ok(results.length)
process.exit(results.every(Boolean) ? 0 : 1)
