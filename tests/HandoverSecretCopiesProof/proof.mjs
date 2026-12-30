// A real backend in API-key mode, then in OIDC mode with a local issuer, on one Postgres and one
// real kube-apiserver. An admin hands sessions over; the secret copies of the paused and the
// scheduled one are read from the API server at each step. README.md says how to run it.
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'

const { BACKEND_DLL, KUBECONFIG_ADMIN, KUBE_TOKEN, KUBE_CA, PG, WORK } = process.env
const KUBECTL = process.env.KUBECTL || 'kubectl', SERVER = process.env.KUBE_SERVER || 'https://127.0.0.1:16443'
const NS = 'agenthub-sessions', API = `http://127.0.0.1:${process.env.PORT || 18480}`, ISSUER = 'http://127.0.0.1:8090', KEY = crypto.randomBytes(24).toString('hex')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (ok, what, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${!ok && detail ? ' (' + detail + ')' : ''}`) }
const home = path.join(WORK, 'home')
fs.mkdirSync(path.join(home, '.kube'), { recursive: true })
const configure = server => fs.writeFileSync(path.join(home, '.kube/config'), JSON.stringify({ apiVersion: 'v1', kind: 'Config', 'current-context': 't',
  clusters: [{ name: 't', cluster: { server, ...(server.startsWith('https') && { 'certificate-authority': KUBE_CA }) } }],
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
async function start(auth, server = SERVER) {
  if (backend) { const ended = new Promise(r => backend.on('exit', r)); backend.kill('SIGKILL'); await ended }
  configure(server)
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
const raw = (args, input) => execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, '-n', NS, ...args], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
const create = object => { try { raw(['create', '-f', '-'], JSON.stringify(object)); return true } catch (e) { if (/AlreadyExists|already exists/.test(e.stderr)) return false; throw e } }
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
/** Refuses to create a pod; a dry run passes, so a start gets as far as its request. */
async function refusePods(on) {
  const kubectl = (args, input) => execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, ...args], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  if (!on) kubectl(['delete', 'validatingadmissionpolicy,validatingadmissionpolicybinding', 'proof-pods', '--ignore-not-found'])
  else kubectl(['apply', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [
    { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicy', metadata: { name: 'proof-pods' }, spec: { failurePolicy: 'Fail',
      matchConstraints: { resourceRules: [{ apiGroups: [''], apiVersions: ['v1'], resources: ['pods'], operations: ['CREATE'] }] },
      validations: [{ expression: "request.dryRun && object.metadata.name != 'probe'" }] } },
    { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicyBinding', metadata: { name: 'proof-pods' }, spec: { policyName: 'proof-pods', validationActions: ['Deny'] } }] }))
  for (let i = 0; ; i++) {
    let refused = false
    try { raw(['create', '--dry-run=server', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'probe' }, spec: { serviceAccountName: 'agenthub-agent', containers: [{ name: 'c', image: 'proof' }] } })) }
    catch (e) { refused = /proof-pods/.test(e.stderr); if (!refused) throw e }
    if (refused === on) return
    if (i > 40) throw new Error('the policy did not change')
    await sleep(250)
  }
}

if (process.argv[2] === 'held') {
  // Backend A (API-key mode) asks for a pod and ends before the answer; the request is held by a proxy in
  // this script and arrives later. Backend B (team login, same database) hands the data over meanwhile.
  const ca = fs.readFileSync(KUBE_CA), server = new URL(SERVER)
  let arrived, release
  const here = new Promise(r => { arrived = r }), go = new Promise(r => { release = r })
  let admitted = null
  http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const holding = hold && req.method === 'POST' && req.url.includes('/pods')
    if (holding) { arrived(); await go }
    const up = https.request({ host: server.hostname, port: server.port, method: req.method, path: req.url, headers: req.headers, ca }, r => {
      if (holding) admitted = r.statusCode
      res.writeHead(r.statusCode, r.headers); r.pipe(res)
    })
    up.on('error', () => res.destroy())
    up.end(Buffer.concat(chunks))
  }).listen(18489, '127.0.0.1')
  let hold = false
  await start({ Auth__ApiKey: KEY }, 'http://127.0.0.1:18489')
  await must(KEY, 'PUT', '/api/credentials', { anthropicApiKey: 'sk-test-proof' })
  const s = await must(KEY, 'POST', '/api/sessions', { mode: 'Interactive', agent: 'Claude', authMode: 'ApiKey', title: 'held start' })
  await must(KEY, 'POST', `/api/sessions/${s.id}/pause`)
  hold = true
  const resume = must(KEY, 'POST', `/api/sessions/${s.id}/resume`).catch(() => null)
  await here
  if (process.argv[3] === 'again') {
    // Another backend in A's mode starts the session once more and gets a definite no. That says nothing
    // about the request still on its way.
    await start({ Auth__ApiKey: KEY })
    await refusePods(true)
    const again = await fetch(API + `/api/sessions/${s.id}/resume`, { method: 'POST', headers: { Authorization: 'Bearer ' + KEY } })
    await refusePods(false)
    const after = (await must(KEY, 'GET', '/api/sessions')).find(x => x.id === s.id)
    const pod = raw(['get', 'pod', 'session-' + s.id, '-o', 'name', '--ignore-not-found']).trim()
    check(after?.phase === 'Failed' && after.failureReason.includes('422') && !pod, 'held: a second start is refused by the API server', JSON.stringify([again.status, after?.phase, after?.failureReason, pod]))
  }
  // Ends A by force, then starts B.
  await start({ Oidc__Authority: ISSUER, Oidc__RequireHttpsMetadata: 'false', Oidc__ClientId: 'proof501', Oidc__Audience: 'proof501' })
  await resume
  const root = await signIn('root'), next = await signIn('alice')
  for (const t of [root, next]) await must(t, 'GET', '/api/admin/access')
  const attempt = async () => {
    const preview = await must(root, 'POST', '/api/admin/handover/preview', { from: 'admin', to: 'alice', includeCredentials: false })
    if (!preview.token) return 'live: ' + preview.liveSessions.join()
    const r = await fetch(API + '/api/admin/handover/apply', { method: 'POST', headers: { Authorization: 'Bearer ' + root, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: preview.token }) })
    return r.status + ' ' + await r.text()
  }
  const first = await attempt()
  check(first.startsWith('409') && first.includes('sessions_busy') && first.includes('held start') && first.includes('clears by itself'), 'held: refused while the request is on its way', first.slice(0, 200))
  release()
  while (admitted === null) await sleep(100)
  check(admitted === 201, 'held: the pod arrives after its backend ended', String(admitted))
  const second = await attempt()
  check(second === 'live: ' + s.id, 'held: then the pod itself keeps the handover out', second.slice(0, 200))
  check((await must(next, 'GET', '/api/sessions')).length === 0, 'held: nothing was handed over')
  identity.kill()
  console.log(`${results.filter(Boolean).length}/${results.length} passed`)
  process.exit(results.every(Boolean) ? 0 : 1)
}

/** Refuses every write and delete of a session's secret copies, so an answer can neither be delivered nor taken back. */
async function refuseCopies(on) {
  const kubectl = (args, input) => execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, ...args], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  if (!on) kubectl(['delete', 'validatingadmissionpolicy,validatingadmissionpolicybinding', 'proof-copies', '--ignore-not-found'])
  else kubectl(['apply', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [
    { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicy', metadata: { name: 'proof-copies' }, spec: { failurePolicy: 'Fail',
      matchConstraints: { resourceRules: [{ apiGroups: [''], apiVersions: ['v1'], resources: ['secrets'], operations: ['CREATE', 'UPDATE', 'DELETE'] }] },
      matchConditions: [{ name: 'copies', expression: "(request.operation == 'DELETE' ? oldObject : object).metadata.name.startsWith('session')" }], validations: [{ expression: 'false' }] } },
    { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicyBinding', metadata: { name: 'proof-copies' }, spec: { policyName: 'proof-copies', validationActions: ['Deny'] } }] }))
  for (let i = 0; ; i++) {
    let refused = false
    try { kubectl(['-n', NS, 'create', '--dry-run=server', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 'session-probe' } })) } catch { refused = true }
    if (refused === on) return
    if (i > 40) throw new Error('the policy did not change')
    await sleep(250)
  }
}
const ask = async (token, method, route, body, headers = {}) => {
  const r = await fetch(API + route, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) })
  return { status: r.status, text: await r.text() }
}

if (process.argv[2] === 'answer') {
  // An answer is stuck half-way when its backend ends. The handover waits for its clean-up, which a
  // backend starts three minutes after the answer began at the earliest.
  await start({ Auth__ApiKey: KEY })
  await must(KEY, 'PUT', '/api/credentials', { anthropicApiKey: 'sk-test-proof' })
  const held = await must(KEY, 'POST', '/api/secrets', { name: 'ANSWERED', delivery: 'env', value: 'synthetic-answer' })
  const s = await must(KEY, 'POST', '/api/sessions', { mode: 'Interactive', agent: 'Claude', authMode: 'ApiKey', title: 'answer' })
  const pod = JSON.parse(execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, '-n', NS, 'get', 'pod', 'session-' + s.id, '-o', 'json'], { encoding: 'utf8' }))
  const token = pod.spec.containers[0].env.find(e => e.name === 'AGENTHUB_CALLBACK_TOKEN').value
  const asked = JSON.parse((await ask(KEY, 'POST', `/internal/sessions/${s.id}/secret-requests`, { name: 'ANSWERED', delivery: 'env', purpose: 'proof' }, { 'X-Agent-Token': token })).text)
  await must(KEY, 'POST', `/api/sessions/${s.id}/pause`)
  await refuseCopies(true)
  const answered = await ask(KEY, 'POST', `/api/secret-requests/${asked.id}/provide`, { secretId: held.id })
  check(answered.status === 503, 'answer: not delivered', answered.status + ' ' + answered.text.slice(0, 200))
  await start({ Oidc__Authority: ISSUER, Oidc__RequireHttpsMetadata: 'false', Oidc__ClientId: 'proof501', Oidc__Audience: 'proof501' })
  await refuseCopies(false)
  const root = await signIn('root'), next = await signIn('alice')
  for (const t of [root, next]) await must(t, 'GET', '/api/admin/access')
  const from = Date.now()
  const attempt = async () => ask(root, 'POST', '/api/admin/handover/apply', { token: (await must(root, 'POST', '/api/admin/handover/preview', { from: 'admin', to: 'alice', includeCredentials: true })).token })
  let answer = await attempt()
  check(answer.status === 409 && answer.text.includes('answers_in_progress') && answer.text.includes('within a few minutes'), 'answer: the handover is refused and says so', answer.status + ' ' + answer.text.slice(0, 200))
  check((await must(next, 'GET', '/api/sessions')).length === 0, 'answer: nothing was handed over')
  while (answer.status === 409 && Date.now() - from < 330000) { await sleep(5000); answer = await attempt() }
  check(answer.status === 200, `answer: handed over once it was taken back (${Math.round((Date.now() - from) / 1000)} s)`, answer.status + ' ' + answer.text.slice(0, 200))
  const now = (await must(next, 'GET', '/api/sessions')).find(x => x.id === s.id)
  check((now?.secretGrants ?? ['?']).length === 0 && copy(s.id).values.length === 0, 'answer: the session does not have the secret', JSON.stringify(now?.secretGrants) + ' ' + copy(s.id).values.length)
  identity.kill()
  console.log(`${results.filter(Boolean).length}/${results.length} passed`)
  process.exit(results.every(Boolean) ? 0 : 1)
}
for (const credentials of [true, false]) {
  const how = credentials ? 'with credentials' : 'without credentials', to = credentials ? 'alice' : 'bob', from = credentials ? 'admin' : 'dev'
  await start(credentials ? { Auth__ApiKey: KEY } : { Auth__InsecureDevMode: 'true' })
  await must(KEY, 'PUT', '/api/credentials', { anthropicApiKey: 'sk-test-proof' })
  const one = 'synthetic-env-' + from, two = 'synthetic-file-' + from
  const e = await must(KEY, 'POST', '/api/secrets', { name: 'PROOF_ENV', delivery: 'env', value: one })
  const f = await must(KEY, 'POST', '/api/secrets', { name: 'proof.txt', delivery: 'file', value: two })
  const make = extra => must(KEY, 'POST', '/api/sessions', { mode: 'Interactive', agent: 'Claude', authMode: 'ApiKey', title: 'handover', secretIds: [e.id, f.id], ...extra })
  const paused = await make({}), untouched = await make({}), scheduled = await make({ mode: 'Scheduled', schedule: '0 3 * * *', prompt: 'report' })
  // What a create that was on its way at the handover would still bring.
  const late = [['pod', paused], ['cronjob', scheduled]].map(([kind, s]) => {
    const { apiVersion, kind: k, metadata: { name, labels, annotations }, spec } = JSON.parse(raw(['get', kind, 'session-' + s.id, '-o', 'json']))
    delete spec.nodeName
    return { apiVersion, kind: k, metadata: { name, labels, annotations }, spec }
  })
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
  if (credentials) check(!create(late[1]), `${how}: the new schedule keeps a late one out`)
  else {
    check(late.every(create), `${how}: a late pod and a late schedule of the previous owner arrive`)
    const gone = () => late.every(o => !raw(['get', o.kind, o.metadata.name, '-o', 'name', '--ignore-not-found']).trim())
    const from = Date.now()
    while (!gone() && Date.now() - from < 60000) await sleep(500)
    check(gone(), `${how}: the regular pass removes both (${Math.round((Date.now() - from) / 1000)} s, delay 20 s)`)
    check(copy(paused.id).values.length === 0 && copy(scheduled.id).values.length === 0, `${how}: the copies stay as they were`)
  }
  await must(next, 'PUT', '/api/credentials', { anthropicApiKey: 'sk-test-proof' })
  await must(next, 'POST', `/api/sessions/${untouched.id}/resume`)
  const resumed = copy(untouched.id)
  check(resumed.owners === label(to) && resumed.values.join() === (credentials ? 'synthetic-second' : ''), `${how}: a resumed session starts with the new owner's secrets`, resumed.values.join())
}
identity.kill()
console.log(`${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
