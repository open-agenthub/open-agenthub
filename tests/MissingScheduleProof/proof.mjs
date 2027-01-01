// See README.md.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import { once } from 'node:events'

const { DP_CERT, DP_KEY, HUB_DLL, OUT, CHROME, KUBECTL, KUBECONFIG_ADMIN, PLAYWRIGHT_FROM, HUB_HOME, PG } = process.env
const { chromium } = createRequire(PLAYWRIGHT_FROM)('playwright-core')
const FIRST = 'http://127.0.0.1:8080', SECOND = 'http://127.0.0.1:8081', PAGE = 'http://127.0.0.1:5173'
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (what, test, seconds = 30) => { for (let i = 0; i < seconds * 5; i++) { if (await test()) return; await wait(200) } throw new Error('never: ' + what) }
const children = new Set()
function run(command, args, options) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
  child.log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { child.log = (child.log + data).slice(-20000) })
  children.add(child)
  return child
}
const kubectl = (...args) => execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, '-n', 'agenthub-sessions', ...args], { encoding: 'utf8' })
const schedules = () => kubectl('get', 'cronjobs', '-o', 'name').split('\n').filter(Boolean).map(name => name.replace('cronjob.batch/session-', ''))
const call = async (hub, method, path, body) => { const res = await fetch(hub + '/api' + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: res.status, body: await res.json().catch(() => null) } }
const listed = async id => (await call(FIRST, 'GET', '/sessions')).body.find(s => s.id === id)
const routine = title => ({ title, prompt: 'Write the report', mode: 'Scheduled', schedule: '0 6 * * *', timeZone: 'Etc/UTC', agent: 'Claude', authMode: 'ApiKey' })

const cluster = { down: false, direct: 'pass', secrets: 'pass', lists: 0, held: 0 }
const target = JSON.parse(kubectl('config', 'view', '--raw', '-o', 'json')).clusters[0].cluster
const apiServer = new URL(target.server), ca = readFileSync(target['certificate-authority'])
// The rig's own server, and nothing else, whatever the kubeconfig says.
const apiPort = Number(apiServer.port)
assert.ok(apiServer.hostname === '127.0.0.1' && Number.isInteger(apiPort) && apiPort > 0, 'the API server must be on 127.0.0.1 with a port')
const kube = http.createServer((req, res) => {
  const isList = req.method === 'GET' && /\/cronjobs\?/.test(req.url), isDirect = isList && !/resourceVersion=0/.test(req.url)
  if (isList) cluster.lists++
  if (cluster.down) return req.socket.destroy()
  if (isDirect && cluster.direct !== 'pass') return res.writeHead(cluster.direct, { 'Content-Type': 'application/json' }).end(JSON.stringify({ kind: 'Status', apiVersion: 'v1', status: 'Failure', code: cluster.direct }))
  // The configuration of a new routine is written after its row and before its CronJob is asked for.
  if (cluster.secrets === 'hold' && req.method === 'POST' && /\/secrets(\?|$)/.test(req.url)) { cluster.held++; return }
  const upstream = https.request({ host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: req.headers, ca }, answer => { res.writeHead(answer.statusCode, answer.headers); answer.pipe(res) })
  upstream.on('error', () => res.destroy())
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
})

const results = []
const check = (name, ok, seen) => { results.push(name); assert.ok(ok, name + (seen === undefined ? '' : ': ' + JSON.stringify(seen))); console.log('ok  ' + name) }
let browser, current
try {
  function hub(url) {
    const env = { ...process.env, HOME: HUB_HOME, ASPNETCORE_URLS: url, ASPNETCORE_ENVIRONMENT: 'Production', Auth__InsecureDevMode: 'true',
      ConnectionStrings__Postgres: PG, AgentHub__Namespace: 'agenthub-sessions', AgentHub__CallbackBaseUrl: url, AgentHub__AgentPort: '7699',
      AgentHub__AgentImage: 'registry.example.com/agent:proof', AgentHub__ClaudeAgentImage: 'registry.example.com/agent-claude:proof', Browser__Enabled: 'false', AgentHub__MaxRunningSessionsPerOwner: '200',
      DataProtection__CertificatePem: readFileSync(DP_CERT, 'utf8'), DataProtection__PrivateKeyPem: readFileSync(DP_KEY, 'utf8') }
    for (const name of ['KUBERNETES_SERVICE_HOST', 'KUBERNETES_SERVICE_PORT', 'KUBECONFIG']) delete env[name]
    return run(process.env.DOTNET || 'dotnet', [HUB_DLL], { env, cwd: HUB_HOME })
  }
  const up = url => until(url + ' is up', async () => (await fetch(url).catch(() => null))?.ok, 60)
  kube.listen(18001, '127.0.0.1')
  let first = hub(FIRST)
  await up(FIRST + '/api/sessions')
  hub(SECOND)
  run(process.execPath, ['node_modules/vite/bin/vite.js', '--port', '5173', '--strictPort', '--host', '127.0.0.1'], { cwd: new URL('../../frontend', import.meta.url).pathname })
  await Promise.all([up(SECOND + '/api/sessions'), up(PAGE)])
  await call(FIRST, 'PUT', '/credentials', { anthropicApiKey: 'sk-test-proof' })
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })
  async function open(path, width, colorScheme) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, colorScheme, hasTouch: width === 390 })
    const page = current = await context.newPage()
    page.setDefaultTimeout(15000)
    await page.goto(PAGE + path)
    return page
  }

  const { body: one } = await call(FIRST, 'POST', '/sessions', routine('Daily report'))
  cluster.lists = 0
  check('a routine with its schedule: no notice, one request', !(await listed(one.id)).scheduleState && cluster.lists === 1, cluster.lists)

  for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
    kubectl('delete', 'cronjob', `session-${one.id}`)
    const page = await open('/routines', width, scheme), row = page.locator(`[data-session-item="${one.id}"]`), button = row.locator('[data-create-schedule]')
    await button.waitFor()
    await page.screenshot({ path: `${OUT}/missing-list-${width}-${scheme}.png` })
    const box = await button.boundingBox(), least = width === 390 ? 44 : 24
    check(`removed with kubectl, ${width} ${scheme}: shown in the list, button large enough and in view, no sideways scrolling`, box.height >= least && box.width >= least && box.y + box.height <= 844
      && !(await row.innerText()).includes('Next run') && await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), box)
    check('looking created nothing', !schedules().includes(one.id))
    const detail = await open('/s/' + one.id, width, scheme)
    await detail.locator('[data-create-schedule]').waitFor()
    await detail.screenshot({ path: `${OUT}/missing-page-${width}-${scheme}.png` })
    check('and on its page, without sideways scrolling', await detail.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await detail.context().close()
    current = page
    await button.focus(); await page.keyboard.press('Enter')
    await page.locator('[data-toast]').filter({ hasText: 'has its schedule again' }).waitFor()
    await button.waitFor({ state: 'detached' })
    await page.screenshot({ path: `${OUT}/again-list-${width}-${scheme}.png` })
    check('one press by keyboard: the CronJob is back, the notice is gone, the focus is in the row', schedules().filter(id => id === one.id).length === 1 && (await row.innerText()).includes('Next run')
      && await page.evaluate(() => document.activeElement.matches('[data-session-open]')))
    await page.context().close()
  }

  kubectl('patch', 'cronjob', `session-${one.id}`, '-p', '{"spec":{"suspend":true}}')
  check('suspended: no notice', !(await listed(one.id)).scheduleState)

  kubectl('delete', 'cronjob', `session-${one.id}`)
  cluster.direct = 503
  check('no second answer: unknown, no claim', (await listed(one.id)).scheduleState === 'unknown')
  cluster.direct = 'pass'
  const outage = await open('/routines', 1440, 'light')
  await outage.locator('[data-create-schedule]').waitFor()
  await call(FIRST, 'POST', `/sessions/${one.id}/schedule`)
  await outage.locator('[data-create-schedule]').waitFor({ state: 'detached' })
  cluster.down = true
  await outage.locator('[data-load-problem]').waitFor({ timeout: 60000 })
  check('the cluster does not answer at all: the page says that loading failed and raises no alarm', await outage.locator('[data-missing-schedule]').count() === 0 && await outage.locator(`[data-session-item="${one.id}"]`).count() === 1)
  cluster.down = false
  await outage.context().close()

  kubectl('delete', 'cronjob', `session-${one.id}`)
  const presses = await Promise.all(Array.from({ length: 10 }, (_, i) => call(i % 2 ? FIRST : SECOND, 'POST', `/sessions/${one.id}/schedule`)))
  const statuses = presses.map(p => p.status)
  check('ten presses on two hubs: one CronJob, and every answer is done or busy', statuses.includes(200) && statuses.every(s => [200, 409].includes(s)) && schedules().filter(id => id === one.id).length === 1, statuses)

  const before = new Set((await call(FIRST, 'GET', '/sessions')).body.map(s => s.id))
  cluster.secrets = 'hold'
  const broken = call(FIRST, 'POST', '/sessions', routine('Half a routine')).catch(() => 'lost')
  await until('the routine is stored and its configuration held', () => cluster.held > 0)
  first.kill('SIGKILL'); await once(first, 'exit')
  check('the hub is killed between both steps', await broken === 'lost')
  cluster.secrets = 'pass'
  first = hub(FIRST)
  await up(FIRST + '/api/sessions')
  const half = (await call(FIRST, 'GET', '/sessions')).body.find(s => !before.has(s.id))
  check('the routine it left is shown as one without a schedule', half?.title === 'Half a routine' && half.scheduleState === 'missing' && !schedules().includes(half.id), half)
  check('and can be given its schedule', (await call(FIRST, 'POST', `/sessions/${half.id}/schedule`)).status === 200 && schedules().includes(half.id) && !(await listed(half.id)).scheduleState)

  for (let i = 0; i < 58; i++) assert.equal((await call(FIRST, 'POST', '/sessions', routine('Routine ' + i))).status, 200)
  const count = async () => { cluster.lists = 0; const all = (await call(FIRST, 'GET', '/sessions')).body; return { requests: cluster.lists, missing: all.filter(s => s.scheduleState === 'missing').length, routines: all.length } }
  const intact = await count()
  kubectl('delete', 'cronjob', `session-${half.id}`)
  const single = await count()
  kubectl('delete', 'cronjobs', '--all')
  const all = await count()
  console.log(JSON.stringify({ intact, single, all }))
  check('60 routines: 1 request when all is well, 2 with one missing, 3 with all missing', intact.routines === 60 && intact.requests === 1 && !intact.missing && single.requests === 2 && single.missing === 1 && all.requests === 3 && all.missing === 60)
  console.log(`${results.length} of ${results.length}`)
} catch (error) {
  console.error(error)
  await current?.screenshot({ path: `${OUT}/failure.png` }).catch(() => {})
  for (const child of children) console.error(child.log.slice(-1200))
  process.exitCode = 1
} finally {
  await browser?.close()
  kube.closeAllConnections(); kube.close()
  for (const child of children) if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit') }
}
