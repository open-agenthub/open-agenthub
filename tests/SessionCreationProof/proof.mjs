// See README.md. Everything runs against the real hub; the proxy in between breaks real connections.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import { once } from 'node:events'

const { DP_CERT, DP_KEY, HUB_DLL, OUT, CHROME, KUBECTL, KUBECONFIG_ADMIN, PLAYWRIGHT_FROM, HUB_HOME, PG } = process.env
const { chromium } = createRequire(PLAYWRIGHT_FROM)('playwright-core')
const HUB = 'http://127.0.0.1:8081', PAGE = 'http://127.0.0.1:5173', KUBE = 18001
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const children = []
function run(command, args, options) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
  child.log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { child.log = (child.log + data).slice(-20000) })
  children.push(child)
  return child
}
async function up(url, child) {
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw new Error('ended early:\n' + child.log)
    try { if ((await fetch(url)).ok) return } catch { /* not yet */ }
    await wait(200)
  }
  throw new Error('not up: ' + url + '\n' + child.log)
}
const api = async (path, init) => { const res = await fetch(HUB + '/api' + path, { headers: { 'Content-Type': 'application/json' }, ...init }); return { status: res.status, body: await res.json().catch(() => null) } }
const sessions = async () => (await api('/sessions')).body
const names = kind => execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, '-n', 'agenthub-sessions', 'get', kind, '-o', 'name'], { encoding: 'utf8' }).split('\n').filter(Boolean)
const pods = () => names('pods'), schedules = () => names('cronjobs')

// Between the hub and the real API server: what becomes of a request for a CronJob.
const cluster = { schedule: 'pass', asked: 0 }
const target = JSON.parse(execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, 'config', 'view', '--raw', '-o', 'json'], { encoding: 'utf8' })).clusters[0].cluster
// Where a proxied request goes: always the given server, whatever the path looks like.
function onServer(server, path) {
  const { pathname, search } = new URL(path, 'http://request.invalid')
  const url = new URL(pathname + search, server)
  if (url.origin !== new URL(server).origin) throw new Error('not on ' + server)
  return url
}
const apiServer = new URL(target.server), ca = readFileSync(target['certificate-authority'])
const kube = http.createServer((req, res) => {
  const isSchedule = req.method === 'POST' && /\/cronjobs(\?|$)/.test(req.url)
  if (isSchedule) cluster.asked++
  if (isSchedule && Number(cluster.schedule)) {
    req.resume()
    return res.writeHead(cluster.schedule, { 'Content-Type': 'application/json' }).end(JSON.stringify({ kind: 'Status', apiVersion: 'v1', status: 'Failure', code: cluster.schedule }))
  }
  // The address is the one from the kubeconfig that was handed over; the certificate is its own test CA's.
  const upstream = https.request(onServer(apiServer.origin, req.url), { method: req.method, headers: req.headers, ca }, answer => {
    if (isSchedule && cluster.schedule === 'answer lost') { answer.resume(); return answer.on('end', () => req.socket.destroy()) }
    res.writeHead(answer.statusCode, answer.headers); answer.pipe(res)
  })
  upstream.on('error', () => res.destroy())
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
})

// What happens to the page's requests: how a start is treated, whether asking for it works, whether a project waits.
const net = { start: 'pass', ask: true, project: null, starts: [], asks: 0 }
const proxy = http.createServer((req, res) => {
  const isStart = req.method === 'POST' && req.url === '/api/sessions'
  const isAsk = req.url.startsWith('/api/sessions/created/')
  if (isAsk) { net.asks++; if (net.ask === 500) return res.writeHead(500).end('{"error":"x"}'); if (!net.ask) return req.socket.destroy() }
  const chunks = []
  req.on('data', chunk => chunks.push(chunk)).on('end', async () => {
    if (isStart) net.starts.push(req.headers['idempotency-key'])
    if (isStart && net.start === 'never arrives') return req.socket.destroy()
    if (isStart && net.start === 'stuck') return
    if (req.method === 'POST' && req.url === '/api/projects' && net.project) await net.project
    const known = isStart && net.start === 'cut' ? new Set((await sessions()).map(s => s.id)) : null
    const upstream = http.request(onServer(HUB, req.url), { method: req.method, headers: req.headers }, answer => {
      if (known) return
      if (isStart && net.start === 'no answer') return answer.resume()
      if (isStart && net.start === 'half') {
        const parts = []
        return answer.on('data', part => parts.push(part)).on('end', () => {
          const body = Buffer.concat(parts)
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(body.subarray(0, body.length / 2))
        })
      }
      res.writeHead(answer.statusCode, answer.headers); answer.pipe(res)
    })
    upstream.on('error', () => res.destroy())
    upstream.end(Buffer.concat(chunks))
    if (!known) return
    // Both sides of the connection go as soon as the session is stored, while its start may still run.
    while (!(await sessions()).some(s => !known.has(s.id))) await wait(5)
    upstream.destroy(); req.socket.destroy()
  })
})

const results = []
const check = (name, ok) => { results.push(name); assert.ok(ok, name); console.log('ok  ' + name) }
let browser, current
try {
  const env = { ...process.env, HOME: HUB_HOME, ASPNETCORE_URLS: HUB, ASPNETCORE_ENVIRONMENT: 'Production', Auth__InsecureDevMode: 'true',
    ConnectionStrings__Postgres: PG, AgentHub__Namespace: 'agenthub-sessions', AgentHub__CallbackBaseUrl: HUB, AgentHub__AgentPort: '7699',
    AgentHub__AgentImage: 'registry.example.com/agent:proof', AgentHub__ClaudeAgentImage: 'registry.example.com/agent-claude:proof', Browser__Enabled: 'false',
    DataProtection__CertificatePem: readFileSync(DP_CERT, 'utf8'), DataProtection__PrivateKeyPem: readFileSync(DP_KEY, 'utf8') }
  for (const name of ['KUBERNETES_SERVICE_HOST', 'KUBERNETES_SERVICE_PORT', 'KUBECONFIG']) delete env[name]
  const hub = run(process.env.DOTNET || 'dotnet', [HUB_DLL], { env, cwd: HUB_HOME })
  const vite = run(process.execPath, ['node_modules/vite/bin/vite.js', '--port', '5173', '--host', '127.0.0.1'], { cwd: new URL('../../frontend', import.meta.url).pathname })
  proxy.listen(8080, '127.0.0.1'); kube.listen(KUBE, '127.0.0.1')
  await Promise.all([up(HUB + '/api/sessions', hub), up(PAGE, vite)])
  await api('/credentials', { method: 'PUT', body: JSON.stringify({ anthropicApiKey: 'sk-test-proof' }) })
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] })

  async function open(options = {}) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options })
    const page = current = await context.newPage()
    page.setDefaultTimeout(8000)
    // New task has no address of its own; a phone has its own button for it.
    await page.goto(PAGE + '/sessions')
    await page.locator('button[data-new-task]:visible, [data-phone-new]:visible').first().click()
    await page.locator('[data-submit]:not([disabled])').waitFor()
    return page
  }
  const fill = (page, text) => page.locator('textarea[data-new-task]').fill(text)
  const note = page => page.locator('[data-start-note]')
  const leftForm = page => page.waitForURL(url => url.pathname.startsWith('/s/'), { timeout: 20000 })
  const opened = (page, id) => page.waitForURL(url => url.pathname.includes(id), { timeout: 20000 })
  const added = async before => (await sessions()).filter(s => !before.some(b => b.id === s.id))
  const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png` })

  { // 1
    const before = await sessions(), page = await open()
    await fill(page, 'Plain start'); await page.locator('[data-submit]').click()
    await leftForm(page)
    const [session, ...more] = await added(before)
    check('a start creates one session and opens it', session && !more.length && page.url().includes(session.id))
    await page.context().close()
  }
  { // 2
    const before = await sessions(), podsBefore = pods().length, page = await open()
    net.start = 'cut'; net.asks = 0; net.starts = []
    await fill(page, 'Cut connection'); await page.locator('[data-submit]').click()
    await note(page).filter({ hasText: 'Checking whether the session has started' }).waitFor()
    await shot(page, 'checking-1440-light')
    await leftForm(page)
    const [session, ...more] = await added(before)
    check('a cut connection: the page finds the session and opens it', session && !more.length && page.url().includes(session.id) && net.starts.length === 1 && net.asks > 0)
    for (let i = 0; i < 50 && pods().length === podsBefore; i++) await wait(100)
    check('the start went on without the page: its pod exists', pods().length === podsBefore + 1)
    await page.context().close()
  }
  { // 3
    const before = await sessions(), page = await open({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' })
    net.start = 'never arrives'; net.starts = []
    await fill(page, 'Never arrived'); await page.locator('[data-submit]').click()
    const error = page.locator('[data-new-error]')
    await error.filter({ hasText: 'not known whether this was started' }).waitFor({ timeout: 25000 })
    await shot(page, 'unknown-390-dark')
    check('a request that never arrived starts nothing', !(await added(before)).length)
    net.start = 'pass'
    await page.locator('[data-submit]').click()
    await leftForm(page)
    check('pressed again, the same start creates one session', (await added(before)).length === 1 && net.starts.length === 2 && net.starts[0] === net.starts[1])
    await page.context().close()
  }
  { // 4
    const before = await sessions(), page = await open()
    net.start = 'cut'; net.ask = false; net.starts = []
    await fill(page, 'First text'); await page.locator('[data-submit]').click()
    const error = page.locator('[data-new-error]')
    await error.filter({ hasText: 'not known' }).waitFor({ timeout: 25000 })
    net.start = 'pass'; net.ask = true
    await fill(page, 'Changed text'); await page.locator('[data-submit]').click()
    await error.filter({ hasText: 'Your changes were not started' }).waitFor()
    await shot(page, 'arrived-after-all-1440-light')
    check('changed after an unknown start: the earlier one is named, nothing else starts', (await added(before)).length === 1 && (await error.innerText()).includes('First text'))
    await page.locator('[data-submit]').click()
    await leftForm(page)
    check('the next press starts the changed task under a new key', (await added(before)).length === 2 && net.starts[2] !== net.starts[0])
    await page.context().close()
  }
  { // 5
    const before = await sessions(), page = await open()
    let release; net.project = new Promise(resolve => { release = resolve }); net.starts = []
    await fill(page, 'Cancelled in time')
    await page.locator('select[aria-label="Project"]').selectOption('__new__')
    await page.locator('#new-project-name').fill('Kept ' + Date.now())
    await page.locator('[data-submit]').click()
    await page.locator('[data-new-cancel]').click()
    release(); net.project = null
    await page.getByText('Nothing was started. The project').waitFor()
    await wait(500)
    check('Cancel during the project: no session request, no session', !net.starts.length && !(await added(before)).length)
    await page.context().close()
  }
  for (const [width, scheme] of [[390, 'light'], [1440, 'dark']]) { // 6
    const before = await sessions(), page = await open({ viewport: { width, height: 844 }, colorScheme: scheme })
    net.start = 'cut'; net.starts = []
    await fill(page, 'Late cancel ' + width); await page.locator('[data-submit]').click()
    await page.locator('[data-new-cancel]').focus(); await page.keyboard.press('Enter')
    const openButton = page.locator('[data-open-started]')
    await openButton.waitFor({ timeout: 20000 })
    await shot(page, `late-${width}-${scheme}`)
    const boxes = await Promise.all(['[data-open-started]', '[data-new-cancel]'].map(s => page.locator(s).boundingBox()))
    const least = width === 390 ? 44 : 24
    check(`late Cancel with a cut connection at ${width}: focus kept, both buttons in view and large enough`,
      await page.evaluate(() => document.activeElement.matches('[data-new-cancel]')) && boxes.every(b => b.height >= least && b.width >= least && b.y >= 0 && b.y + b.height <= 844)
      && await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const [session, ...more] = await added(before)
    await openButton.click(); await opened(page, session.id)
    check(`Open session leads to the one session at ${width}`, !more.length)
    net.start = 'pass'
    await page.context().close()
  }
  { // 7
    const key = '0f8fad5b-d9cb-469f-a165-' + String(Date.now()).slice(-12), before = await sessions()
    const post = title => api('/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ title, prompt: 'x', mode: 'Interactive' }) })
    const all = await Promise.all(Array.from({ length: 6 }, () => post('same')))
    check('six equal requests at once: one session', all.every(r => r.status === 200) && new Set(all.map(r => r.body.id)).size === 1 && (await added(before)).length === 1)
    check('other content: 409', (await post('other')).status === 409)
    await api('/sessions/' + all[0].body.id, { method: 'DELETE' })
    check('deleted: 410, and not created again', (await post('same')).status === 410 && (await api('/sessions/created/' + key)).status === 410 && !(await added(before)).length)
  }
  const toast = (page, text) => page.locator('[data-toast]').filter({ hasText: text })
  const stored = page => page.evaluate(() => JSON.stringify({ ...sessionStorage }))
  for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) { // 8
    const before = await sessions(), page = await open({ viewport: { width, height: 844 }, colorScheme: scheme })
    net.start = 'no answer'; net.starts = []; net.asks = 0
    await fill(page, 'Private words ' + width + scheme); await page.locator('[data-submit]').click()
    while (!(await added(before)).length) await wait(50)
    const kept = await stored(page)
    await page.reload()
    const [session] = await added(before)
    await opened(page, session.id)
    await toast(page, 'had started before the page was reloaded').waitFor()
    await shot(page, `reload-started-${width}-${scheme}`)
    check(`reload during a start at ${width} ${scheme}: its session is opened, nothing else starts`, net.starts.length === 1 && net.asks > 0 && (await added(before)).length === 1)
    check('only the key was stored, and it is gone after the answer', kept.includes(net.starts[0]) && !kept.includes('Private') && !(await stored(page)).includes(net.starts[0]))
    await page.context().close()
  }
  for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) { // 9
    const before = await sessions(), page = await open({ viewport: { width, height: 844 }, colorScheme: scheme })
    net.start = 'stuck'; net.starts = []
    await fill(page, 'Never stored ' + width + scheme); await page.locator('[data-submit]').click()
    while (!net.starts.length) await wait(50)
    await page.reload()
    await toast(page, 'It is not known yet whether your last task was started').waitFor({ timeout: 25000 })
    await shot(page, `reload-unknown-${width}-${scheme}`)
    const close = await page.locator('[data-toast-close]').first().boundingBox()
    check(`reload before the hub had it at ${width} ${scheme}: the page says so and claims nothing`, !(await added(before)).length && close.width >= 24
      && await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    net.start = 'pass'
    await page.locator('button[data-new-task]:visible, [data-phone-new]:visible').first().click()
    await fill(page, 'Never stored ' + width + scheme); await page.locator('[data-submit]:not([disabled])').click()
    await leftForm(page)
    check('the next start has the same key and creates one session', net.starts.length === 2 && net.starts[0] === net.starts[1] && (await added(before)).length === 1)
    await page.context().close()
  }
  { // 10
    const before = await sessions(), page = await open()
    net.start = 'no answer'; net.ask = 500; net.starts = []
    await fill(page, 'Same text'); await page.locator('[data-submit]').click()
    while (!(await added(before)).length) await wait(50)
    await page.reload()
    await page.locator('button[data-new-task]:visible').first().click()
    net.start = 'pass'
    await fill(page, 'Same text'); await page.locator('[data-submit]:not([disabled])').click()
    await leftForm(page)
    net.ask = true
    check('the same text right after the reload leads to the first session', (await added(before)).length === 1 && net.starts[0] === net.starts[1])
    await page.context().close()
  }
  { // 11
    const before = await sessions(), page = await open()
    net.start = 'half'; net.ask = 500; net.starts = []
    await fill(page, 'Half an answer'); await page.locator('[data-submit]').click()
    await page.locator('[data-new-error]').filter({ hasText: 'did not arrive completely. It is not known' }).waitFor({ timeout: 25000 })
    await shot(page, 'half-1440-light')
    net.start = 'pass'; net.ask = true
    await page.locator('[data-submit]').click()
    await leftForm(page)
    check('half a 200, then 500 while asking: pressed again, it is the same session', (await added(before)).length === 1 && net.starts[0] === net.starts[1])
    await page.context().close()
  }
  const routine = async page => {
    await page.locator('[data-when="routine"]').click()
    await page.locator('[data-routine-time]').fill('06:00')
    await fill(page, 'Write the report')
    await page.locator('[data-submit]:not([disabled])').click()
  }
  for (const fault of [500, 'answer lost']) { // 12
    const before = await sessions(), jobs = schedules().length, page = await open()
    net.start = 'pass'; net.starts = []; net.asks = 0; cluster.schedule = fault; cluster.asked = 0
    await routine(page)
    if (fault === 500) { await note(page).filter({ hasText: 'Checking whether the routine was saved' }).waitFor(); cluster.schedule = 'pass' }
    await leftForm(page)
    const [session, ...more] = await added(before)
    check(`the cluster's answer to a routine is ${fault}: one routine, one CronJob`, !more.length && page.url().includes(session.id) && schedules().length === jobs + 1
      && schedules().some(name => name.endsWith(session.id)) && !session.failureReason)
    cluster.schedule = 'pass'
    await page.context().close()
  }
  { // 13
    const before = await sessions(), jobs = schedules().length, page = await open()
    net.starts = []; cluster.schedule = 500
    await routine(page)
    await page.locator('[data-new-error]').filter({ hasText: 'Press Save routine again' }).waitFor({ timeout: 30000 })
    await shot(page, 'routine-unconfirmed-1440-light')
    check('a cluster that keeps failing: one routine, marked as not confirmed', (await added(before)).length === 1 && /did not confirm the schedule/.test((await added(before))[0].failureReason) && schedules().length === jobs)
    cluster.schedule = 'pass'
    await page.locator('[data-submit]').click()
    await leftForm(page)
    check('pressed again, that routine is completed', (await added(before)).length === 1 && !(await added(before))[0].failureReason && schedules().length === jobs + 1)
    await page.context().close()
  }
  { // 14
    const before = await sessions(), page = await open()
    net.starts = []; cluster.schedule = 403
    await routine(page)
    await page.locator('[data-new-error]').filter({ hasText: 'The routine was not saved' }).waitFor()
    check('a cluster that refuses: nothing is left', !(await added(before)).length)
    cluster.schedule = 'pass'
    await page.locator('[data-submit]').click()
    await leftForm(page)
    check('and the next press is a new start', (await added(before)).length === 1 && net.starts[0] !== net.starts[1])
    await page.context().close()
  }
  console.log(`${results.length} of ${results.length}`)
} catch (error) {
  console.error(error)
  await current?.screenshot({ path: `${OUT}/failure.png` }).catch(() => {})
  for (const child of children) console.error(child.log.slice(-1500))
  process.exitCode = 1
} finally {
  await browser?.close()
  for (const server of [proxy, kube]) { server.closeAllConnections(); server.close() }
  for (const child of children) if (child.exitCode === null) { child.kill(); await once(child, 'exit') }
}
