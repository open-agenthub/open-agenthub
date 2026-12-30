// A real backend in API-key mode, then in OIDC mode with a local issuer, on one Postgres and one
// real kube-apiserver. An admin hands sessions over; the secret copies of the paused and the
// scheduled one are read from the API server at each step. README.md says how to run it.
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const { BACKEND_DLL, KUBECONFIG_ADMIN, KUBE_TOKEN, KUBE_CA, PG, WORK } = process.env
const KUBECTL = process.env.KUBECTL || 'kubectl', SERVER = process.env.KUBE_SERVER || 'https://127.0.0.1:16443'
const NS = 'agenthub-sessions', API = `http://127.0.0.1:${process.env.PORT || 18480}`, ISSUER = 'http://127.0.0.1:8090', KEY = crypto.randomBytes(24).toString('hex')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (ok, what, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${!ok && detail ? ' (' + detail + ')' : ''}`) }
const home = path.join(WORK, 'home')
fs.mkdirSync(path.join(home, '.kube'), { recursive: true })
fs.writeFileSync(path.join(home, '.kube/config'), JSON.stringify({ apiVersion: 'v1', kind: 'Config', 'current-context': 't',
  clusters: [{ name: 't', cluster: { server: SERVER, 'certificate-authority': KUBE_CA } }],
  users: [{ name: 'b', user: { token: KUBE_TOKEN } }], contexts: [{ name: 't', context: { cluster: 't', user: 'b' } }] }), { mode: 0o600 })
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=proof',
  '-keyout', path.join(WORK, 'dp.key'), '-out', path.join(WORK, 'dp.crt')], { stdio: 'ignore' })
const pem = name => fs.readFileSync(path.join(WORK, name), 'utf8')

const children = []
process.on('exit', () => children.forEach(c => c.kill('SIGKILL')))
function run(cmd, args, options) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
  child.text = ''
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', t => { child.text += t })
  children.push(child)
  return child
}
let backend
async function start(auth) {
  if (backend) { const ended = new Promise(r => backend.on('exit', r)); backend.kill('SIGKILL'); await ended }
  backend = run('dotnet', [BACKEND_DLL], { cwd: path.dirname(BACKEND_DLL), env: { ...process.env, HOME: home, ASPNETCORE_URLS: API,
    ASPNETCORE_ENVIRONMENT: 'Production', ConnectionStrings__Postgres: PG, AgentHub__Namespace: NS, AgentHub__CallbackBaseUrl: API, Browser__Enabled: 'false',
    Ee__Admins: 'root', DataProtection__CertificatePem: pem('dp.crt'), DataProtection__PrivateKeyPem: pem('dp.key'), ...auth } })
  for (let i = 0; !await fetch(API + '/healthz').then(r => r.ok, () => false); i++) {
    if (i > 200 || backend.exitCode !== null) throw new Error('backend not up: ' + backend.text.slice(-1500))
    await sleep(200)
  }
}
async function must(token, method, route, body) {
  const r = await fetch(API + route, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
  const text = await r.text()
  if (r.status >= 300) throw new Error(`${method} ${route}: ${r.status} ${r.headers.get('www-authenticate') || ''} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}
async function signIn(user) {
  const verifier = crypto.randomBytes(32).toString('base64url'), redirect = API + '/auth/callback', u = new URL(ISSUER + '/authorize')
  for (const [k, v] of Object.entries({ user, redirect_uri: redirect, nonce: 'n', state: 's', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url') })) u.searchParams.set(k, v)
  const code = new URL((await fetch(u, { redirect: 'manual' })).headers.get('location')).searchParams.get('code')
  const answer = await fetch(ISSUER + '/token', { method: 'POST', body: new URLSearchParams({ code, redirect_uri: redirect, code_verifier: verifier }) })
  return (await answer.json()).access_token
}
const label = owner => 'u-' + crypto.createHash('sha256').update(owner).digest('hex').slice(0, 16)
function copy(id) {
  const read = name => JSON.parse(execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, '-n', NS, 'get', 'secret', name, '-o', 'json', '--ignore-not-found'], { encoding: 'utf8' }) || 'null')
  const both = [read('sessionenv-' + id), read('sessionsecrets-' + id)].filter(Boolean)
  return { owners: [...new Set(both.map(s => s.metadata.labels['agenthub.dev/owner']))].join(), values: both.flatMap(s => Object.values(s.data || {}).map(v => Buffer.from(v, 'base64').toString())) }
}

// Earlier runs leave pods and stored credentials behind. A live pod blocks a handover, and whether
// the new owner has a login of its own decides if a schedule is rebuilt: this run starts empty.
execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, '-n', NS, 'delete', 'cronjobs,pods,secrets', '--all', '--wait=false', '--grace-period=0', '--force'], { stdio: 'ignore' })
async function refuseSchedules(on) {
  const kubectl = (args, input) => execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, ...args], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  if (!on) kubectl(['delete', 'validatingadmissionpolicy,validatingadmissionpolicybinding', 'proof-schedules', '--ignore-not-found'])
  else kubectl(['apply', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [
    { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicy', metadata: { name: 'proof-schedules' }, spec: { failurePolicy: 'Fail',
      matchConstraints: { resourceRules: [{ apiGroups: ['batch'], apiVersions: ['v1'], resources: ['cronjobs'], operations: ['CREATE'] }] }, validations: [{ expression: 'false' }] } },
    { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicyBinding', metadata: { name: 'proof-schedules' }, spec: { policyName: 'proof-schedules', validationActions: ['Deny'] } }] }))
  const probe = JSON.stringify({ apiVersion: 'batch/v1', kind: 'CronJob', metadata: { name: 'probe' }, spec: { schedule: '0 3 * * *', jobTemplate: { spec: { template: { spec: { restartPolicy: 'Never', containers: [{ name: 'a', image: 'x' }] } } } } } })
  for (let i = 0; ; i++) {
    let refused = false
    try { kubectl(['-n', NS, 'create', '--dry-run=server', '-f', '-'], probe) } catch { refused = true }
    if (refused === on) return
    if (i > 40) throw new Error('the policy did not change')
    await sleep(250)
  }
}
const identity = run(process.execPath, [new URL('../ApiKeyHandoverProof/identity.mjs', import.meta.url).pathname], { env: { ...process.env, PROOF_ISSUER: ISSUER, UI: API } })
for (const credentials of [true, false]) {
  const how = credentials ? 'with credentials' : 'without credentials', to = credentials ? 'alice' : 'bob', from = credentials ? 'admin' : 'dev'
  await start(credentials ? { Auth__ApiKey: KEY } : { Auth__InsecureDevMode: 'true' })
  await must(KEY, 'PUT', '/api/credentials', { anthropicApiKey: 'sk-test-proof' })
  const one = 'synthetic-env-' + from, two = 'synthetic-file-' + from
  const e = await must(KEY, 'POST', '/api/secrets', { name: 'PROOF_ENV', delivery: 'env', value: one })
  const f = await must(KEY, 'POST', '/api/secrets', { name: 'proof.txt', delivery: 'file', value: two })
  const make = extra => must(KEY, 'POST', '/api/sessions', { mode: 'Interactive', agent: 'Claude', authMode: 'ApiKey', title: 'handover', secretIds: [e.id, f.id], ...extra })
  const paused = await make({}), untouched = await make({}), scheduled = await make({ mode: 'Scheduled', schedule: '0 3 * * *', prompt: 'report' })
  for (const s of [paused, untouched]) await must(KEY, 'POST', `/api/sessions/${s.id}/pause`)
  check([paused, untouched, scheduled].every(s => copy(s.id).values.includes(one) && copy(s.id).values.includes(two)), `${how}: copies before`)

  await start({ AgentHub__SecretCopyRepairDelaySeconds: '20', Oidc__Authority: ISSUER, Oidc__RequireHttpsMetadata: 'false', Oidc__ClientId: 'proof501', Oidc__Audience: 'proof501' })
  const root = await signIn('root'), next = await signIn(to)
  await must(next, 'GET', '/api/admin/access')
  await must(root, 'GET', '/api/admin/access')
  const preview = await must(root, 'POST', '/api/admin/handover/preview', { from, to, includeCredentials: credentials })
  // The first handover cannot finish: the API server refuses the new schedule. Nobody asks again; the
  // backend's own regular pass has to finish it.
  const interrupted = credentials
  if (interrupted) await refuseSchedules(true)
  await must(root, 'POST', '/api/admin/handover/apply', { token: preview.token })
  if (interrupted) {
    const state = async () => (await must(root, 'GET', '/api/admin/handover')).history[0].state
    check(await state() === 'committed', `${how}: interrupted after the switch`)
    await refuseSchedules(false)
    const from = Date.now()
    while (await state() !== 'completed' && Date.now() - from < 45000) await sleep(500)
    check(await state() === 'completed', `${how}: finished without another request (${Math.round((Date.now() - from) / 1000)} s, delay 20 s)`)
  }
  check((await must(next, 'GET', '/api/sessions')).some(s => s.id === paused.id), `${how}: handed over`)

  for (const [name, s] of [['paused', paused], ['scheduled', scheduled]]) {
    const now = copy(s.id)
    check(now.owners === label(to), `${how}: ${name} session's copies carry the new owner`, now.owners)
    if (!credentials) check(now.values.length === 0, `${how}: ${name} session's copies hold what the new owner's store gives`, now.values.length + ' values')
  }
  if (credentials) {
    await must(next, 'DELETE', `/api/secrets/${e.id}`)
    await must(next, 'POST', '/api/secrets', { id: f.id, name: 'proof.txt', delivery: 'file', value: 'synthetic-second' })
    for (const [name, s] of [['paused', paused], ['scheduled', scheduled]])
      check(copy(s.id).values.join() === 'synthetic-second', `${how}: ${name} session's copies follow the new owner's changes`, copy(s.id).values.join())
  }
  await must(next, 'PUT', '/api/credentials', { anthropicApiKey: 'sk-test-proof' })
  await must(next, 'POST', `/api/sessions/${untouched.id}/resume`)
  const resumed = copy(untouched.id)
  check(resumed.owners === label(to) && resumed.values.join() === (credentials ? 'synthetic-second' : ''), `${how}: a resumed session starts with the new owner's secrets`, resumed.values.join())
}
identity.kill()
console.log(`${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
