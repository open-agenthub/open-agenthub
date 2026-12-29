// Two real backend processes on one Postgres and one real kube-apiserver change the same session's
// secret copies at once. Backend A reaches the API server through a proxy in this script that holds
// one chosen write until backend B has gone on. README.md says how to bring the rig up.
// Run: node proof.mjs  (environment: see README.md)
import { execFileSync, spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'

const { BACKEND_DLL, KUBECONFIG_ADMIN, KUBE_TOKEN, KUBE_CA, PG, WORK } = process.env
const NS = process.env.NS || 'agenthub-sessions'
const BASE = Number(process.env.BASE_PORT || 18080)
const KUBECTL = process.env.KUBECTL || 'kubectl'
const ca = fs.readFileSync(KUBE_CA)
const SERVER = new URL(process.env.KUBE_SERVER || 'https://127.0.0.1:16443')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (ok, what, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${ok || !detail ? '' : ' (' + detail + ')'}`) }
const kubectl = (...args) => execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, '-n', NS, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

let hold = null
const holdNext = match => { let arrive, release; hold = { match, arrived: new Promise(r => arrive = r), released: new Promise(r => release = r), arrive, release }; return hold }
const proxy = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  if (hold && /^(POST|PUT)$/.test(req.method) && req.url.includes('/secrets')) {
    const name = JSON.parse(body.toString()).metadata.name
    if (hold.match(name)) { const h = hold; hold = null; h.arrive(name); await h.released }
  }
  const up = https.request({ host: SERVER.hostname, port: SERVER.port, method: req.method, path: req.url, headers: req.headers, ca },
    r => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
  up.on('error', () => res.destroy())
  up.end(body)
})
await new Promise(r => proxy.listen(BASE + 9, '127.0.0.1', r))

// Every replica needs the same key-encryption certificate; this one lives as long as the run.
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=proof',
  '-keyout', path.join(WORK, 'dp.key'), '-out', path.join(WORK, 'dp.crt')], { stdio: 'ignore' })
const pem = name => fs.readFileSync(path.join(WORK, name), 'utf8')

const backends = []
function start(name, port, server, extra = {}) {
  const home = path.join(WORK, name)
  fs.mkdirSync(path.join(home, '.kube'), { recursive: true })
  fs.writeFileSync(path.join(home, '.kube/config'), JSON.stringify({ apiVersion: 'v1', kind: 'Config', 'current-context': 't',
    clusters: [{ name: 't', cluster: { server, ...(server.startsWith('https') && { 'certificate-authority': KUBE_CA }) } }],
    users: [{ name: 'backend', user: { token: KUBE_TOKEN } }], contexts: [{ name: 't', context: { cluster: 't', user: 'backend' } }] }), { mode: 0o600 })
  const log = fs.openSync(path.join(WORK, name + '.log'), 'a')
  backends.push(spawn('dotnet', [BACKEND_DLL], { cwd: path.dirname(BACKEND_DLL), stdio: ['ignore', log, log], env: { ...process.env, HOME: home,
    ASPNETCORE_URLS: `http://127.0.0.1:${port}`, ASPNETCORE_ENVIRONMENT: 'Development', ConnectionStrings__Postgres: PG, AgentHub__Namespace: NS,
    AgentHub__CallbackBaseUrl: `http://127.0.0.1:${port}`, Browser__Enabled: 'false', Auth__InsecureDevMode: 'true',
    DataProtection__CertificatePem: pem('dp.crt'), DataProtection__PrivateKeyPem: pem('dp.key'), ...extra } }))
  return `http://127.0.0.1:${port}`
}
const A = start('a', BASE, `http://127.0.0.1:${BASE + 9}`), B = start('b', BASE + 1, SERVER.origin)
process.on('exit', () => backends.forEach(b => b.kill('SIGKILL')))
async function up(url, child) { for (let i = 0; ; i++) {
  if (await fetch(url + '/healthz').then(r => r.ok, () => false)) break
  if (i > 200 || child.exitCode !== null) throw new Error('backend not up, see ' + WORK)
  await sleep(200)
} }
await Promise.all([up(A, backends[0]), up(B, backends[1])])
async function api(base, method, route, body, headers = {}) {
  const r = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* plain text answer */ }
  return { status: r.status, json, text }
}
const must = async (...args) => { const r = await api(...args); if (r.status >= 300) throw new Error(`${args[1]} ${args[2]}: ${r.status} ${r.text}`); return r.json }

const copyName = (id, delivery) => (delivery === 'env' ? 'sessionenv-' : 'sessionsecrets-') + id
function copy(id, delivery) {
  try {
    const secret = JSON.parse(kubectl('get', 'secret', copyName(id, delivery), '-o', 'json'))
    return { version: secret.metadata.resourceVersion, data: Object.fromEntries(Object.entries(secret.data || {}).map(([k, v]) => [k, Buffer.from(v, 'base64').toString()])) }
  } catch { return null }
}
const show = c => c === null ? 'no copy' : 'keys: ' + (Object.keys(c.data).join(',') || 'none')
let n = 0
const values = []
const value = () => { const v = `synthetic-${process.pid}-${++n}`; values.push(v); return v }
const store = (base, name, delivery, v, id) => must(base, 'POST', '/api/secrets', { name, delivery, value: v, id })
const session = (base, extra) => must(base, 'POST', '/api/sessions', { mode: 'Interactive', agent: 'Claude', authMode: 'ApiKey', title: 'order', ...extra })
const project = (secretIds) => must(B, 'POST', '/api/projects', { name: 'p' + (++n), secretIds })
/** `first` on A, held at its write to the matching copy; `second` on B until it is done or waits. */
async function held(match, first, second, wait = 700) {
  const h = holdNext(match)
  const late = first()
  const name = await Promise.race([h.arrived, sleep(8000).then(() => { throw new Error('no write to hold') })])
  const next = second(name)
  await Promise.race([next, sleep(wait)])
  h.release()
  return Promise.all([late, next])
}

await must(B, 'PUT', '/api/credentials', { anthropicApiKey: 'sk-test-proof' })
for (const delivery of ['env', 'file']) {
  const NAME = delivery === 'env' ? 'THE_SECRET' : 'the-secret.txt'
  const is = name => candidate => candidate === name

  {
    const v1 = value(), v2 = value(), v3 = value()
    const s = await store(B, NAME, delivery, v1), p = await project([s.id]), x = await session(B, { projectId: p.id })
    await held(is(copyName(x.id, delivery)), () => store(A, NAME, delivery, v2, s.id), () => store(B, NAME, delivery, v3, s.id))
    check(copy(x.id, delivery)?.data[NAME] === v3, `${delivery}: value changes`)
    const before = copy(x.id, delivery).version
    await must(A, 'POST', `/api/sessions/${x.id}/resync-secrets`); await must(B, 'POST', `/api/sessions/${x.id}/resync-secrets`)
    check(copy(x.id, delivery).version === before, `${delivery}: an unchanged copy keeps its version`)
    await held(is(copyName(x.id, delivery)), () => store(A, NAME, delivery, value(), s.id), () => must(B, 'DELETE', `/api/sessions/${x.id}`), 3000)
    check(!copy(x.id, 'env') && !copy(x.id, 'file'), `${delivery}: session removal`, show(copy(x.id, delivery)))
    await must(B, 'DELETE', `/api/secrets/${s.id}`)
  }
  {
    const s = await store(B, NAME, delivery, value()), p = await project([]), x = await session(B, { projectId: p.id })
    await held(is(copyName(x.id, delivery)), () => must(A, 'PATCH', `/api/projects/${p.id}`, { secretIds: [s.id] }), () => must(B, 'PATCH', `/api/projects/${p.id}`, { secretIds: [] }))
    check(Object.keys(copy(x.id, delivery)?.data ?? { none: 1 }).length === 0, `${delivery}: selection changes`, show(copy(x.id, delivery)))

    const token = JSON.parse(kubectl('get', 'pod', `session-${x.id}`, '-o', 'json')).spec.containers[0].env.find(e => e.name === 'AGENTHUB_CALLBACK_TOKEN').value
    const request = await must(B, 'POST', `/internal/sessions/${x.id}/secret-requests`, { name: NAME, delivery, purpose: 'proof' }, { 'X-Agent-Token': token })
    await held(is(copyName(x.id, delivery)), () => must(A, 'POST', `/api/secret-requests/${request.id}/provide`, { secretId: s.id }),
      () => must(B, 'PATCH', `/api/sessions/${x.id}`, { secretGrants: [] }))
    check(Object.keys(copy(x.id, delivery)?.data ?? { none: 1 }).length === 0, `${delivery}: grant changes`, show(copy(x.id, delivery)))
    await must(B, 'DELETE', `/api/sessions/${x.id}`)

    await must(B, 'PATCH', `/api/projects/${p.id}`, { secretIds: [s.id] })
    const [created] = await held(name => name.startsWith(delivery === 'env' ? 'sessionenv-' : 'sessionsecrets-'),
      () => session(A, { projectId: p.id }), () => must(B, 'DELETE', `/api/secrets/${s.id}`))
    check(copy(created.id, delivery) && !(NAME in copy(created.id, delivery).data), `${delivery}: first start and store changes`, show(copy(created.id, delivery)))
    await must(B, 'DELETE', `/api/sessions/${created.id}`)
  }
}

// Unscripted: both replicas change values, the selection and sessions for a while.
{
  const e = await store(B, 'LOAD_ENV', 'env', value()), f = await store(B, 'load.txt', 'file', value()), p = await project([e.id, f.id])
  const xs = await Promise.all([1, 2, 3].map(i => session(i % 2 ? A : B, { projectId: p.id })))
  const until = Date.now() + 12000, answers = {}
  const pick = list => list[randomInt(list.length)]
  await Promise.all(Array.from({ length: 6 }, async (_, i) => {
    while (Date.now() < until) {
      const base = i % 2 ? A : B
      const r = await pick([
        () => api(base, 'POST', '/api/secrets', { name: 'LOAD_ENV', delivery: 'env', value: value(), id: e.id }),
        () => api(base, 'POST', '/api/secrets', { name: 'load.txt', delivery: 'file', value: value(), id: f.id }),
        () => api(base, 'PATCH', `/api/projects/${p.id}`, { secretIds: pick([[], [e.id], [f.id], [e.id, f.id]]) })])()
      answers[r.status] = (answers[r.status] || 0) + 1
    }
  }))
  console.log('load answers by status:', JSON.stringify(answers))
  const finalValue = value()
  // The last change of each kind, at the same time on both replicas.
  await Promise.all([store(A, 'LOAD_ENV', 'env', finalValue, e.id), must(B, 'PATCH', `/api/projects/${p.id}`, { secretIds: [e.id] })])
  check(xs.every(x => copy(x.id, 'env')?.data.LOAD_ENV === finalValue && Object.keys(copy(x.id, 'file')?.data ?? { none: 1 }).length === 0), 'load: every copy matches the last state')
  check(Object.keys(answers).every(s => s === '200'), 'load: every change was answered with 200', JSON.stringify(answers))

  // Only the variable copy is left behind, without its session.
  const orphan = JSON.parse(kubectl('get', 'secret', copyName(xs[0].id, 'env'), '-o', 'json'))
  orphan.metadata = { name: 'sessionenv-orphan', labels: { ...orphan.metadata.labels, 'agenthub.dev/session': 'orphan' } }
  fs.writeFileSync(path.join(WORK, 'orphan.json'), JSON.stringify(orphan))
  kubectl('apply', '-f', path.join(WORK, 'orphan.json'))
  await must(A, 'POST', `/api/sessions/${xs[1].id}/resync-secrets`)
  check(copy('orphan', 'env') === null, 'cleanup handles either copy')
  await Promise.all(xs.map((x, i) => must(i % 2 ? A : B, 'DELETE', `/api/sessions/${x.id}`)))
  check(xs.every(x => !copy(x.id, 'env') && !copy(x.id, 'file')), 'removal of all sessions')
}
// Backend A ends during a write and is started again.
for (const [i, delivery] of ['env', 'file'].entries()) {
  const NAME = delivery === 'env' ? 'THE_SECRET' : 'the-secret.txt'
  const s = await store(B, NAME, delivery, value()), p = await project([]), x = await session(B, { projectId: p.id })
  const h = holdNext(name => name === copyName(x.id, delivery))
  const cut = api(A, 'PATCH', `/api/projects/${p.id}`, { secretIds: [s.id] }).catch(() => null)
  await h.arrived
  const a = backends[i === 0 ? 0 : backends.length - 1]
  a.kill('SIGKILL')
  await cut
  const from = Date.now()
  await must(B, 'PATCH', `/api/projects/${p.id}`, { secretIds: [] })
  console.log(`${delivery}: B finished ${Date.now() - from} ms after A ended`)
  h.release()
  await sleep(500)
  console.log(`${delivery}: before the restart: ${show(copy(x.id, delivery))}`)
  start('a', BASE, `http://127.0.0.1:${BASE + 9}`, { AgentHub__SecretCopyRepairDelaySeconds: '3' })
  await up(A, backends.at(-1))
  const started = Date.now()
  const right = () => Object.keys(copy(x.id, delivery)?.data ?? { none: 1 }).length === 0
  while (!right() && Date.now() - started < 10000) await sleep(100)
  check(right(), `${delivery}: right again after a restart with a delay of 3 s (${Date.now() - started} ms after it was up)`, show(copy(x.id, delivery)))
}
const logs = ['a', 'b'].map(name => fs.readFileSync(path.join(WORK, name + '.log'), 'utf8')).join('')
check(!values.some(v => logs.includes(v)), `none of ${values.length} values in the backend logs`)
console.log(`${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
