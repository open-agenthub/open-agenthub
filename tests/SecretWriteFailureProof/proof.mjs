// A real backend process against a real kube-apiserver that refuses secret writes with a message
// repeating the object. Checks what the backend answers and logs. README.md says how to run it.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const { BACKEND_DLL, KUBECONFIG_ADMIN, KUBE_TOKEN, KUBE_CA, PG, WORK } = process.env
const KUBECTL = process.env.KUBECTL || 'kubectl', SERVER = process.env.KUBE_SERVER || 'https://127.0.0.1:16443'
const NS = 'agenthub-sessions', PORT = Number(process.env.PORT || 18380), URL_ = `http://127.0.0.1:${PORT}`
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (ok, what, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${!ok && detail ? ' (' + detail + ')' : ''}`) }
const kubectl = (args, input) => execFileSync(KUBECTL, ['--kubeconfig', KUBECONFIG_ADMIN, '-n', NS, ...args], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })

const home = path.join(WORK, 'home'), logFile = path.join(WORK, 'backend.log')
fs.mkdirSync(path.join(home, '.kube'), { recursive: true })
fs.writeFileSync(path.join(home, '.kube/config'), JSON.stringify({ apiVersion: 'v1', kind: 'Config', 'current-context': 't',
  clusters: [{ name: 't', cluster: { server: SERVER, 'certificate-authority': KUBE_CA } }],
  users: [{ name: 'b', user: { token: KUBE_TOKEN } }], contexts: [{ name: 't', context: { cluster: 't', user: 'b' } }] }), { mode: 0o600 })
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=proof',
  '-keyout', path.join(WORK, 'dp.key'), '-out', path.join(WORK, 'dp.crt')], { stdio: 'ignore' })
const pem = name => fs.readFileSync(path.join(WORK, name), 'utf8'), log = fs.openSync(logFile, 'w')
const backend = spawn('dotnet', [BACKEND_DLL], { cwd: path.dirname(BACKEND_DLL), stdio: ['ignore', log, log], env: { ...process.env, HOME: home,
  ASPNETCORE_URLS: URL_, ASPNETCORE_ENVIRONMENT: 'Production', ConnectionStrings__Postgres: PG, AgentHub__Namespace: NS, AgentHub__CallbackBaseUrl: URL_,
  Browser__Enabled: 'false', Auth__InsecureDevMode: 'true', DataProtection__CertificatePem: pem('dp.crt'), DataProtection__PrivateKeyPem: pem('dp.key'),
  // Never contacted here; with it a pod's environment carries presigned upload urls.
  S3__ServiceUrl: 'http://127.0.0.1:1', S3__Bucket: 'proof', S3__AccessKey: 'proof', S3__SecretKey: 'proof-secret',
  SessionContainers__Enabled: 'true', SessionContainers__HubId: 'agenthub', SessionContainers__NamespacePrefix: NS + '-',
  SessionContainers__ClusterRoleName: 'agenthub-session-containers' } })
process.on('exit', () => backend.kill('SIGKILL'))
for (let i = 0; !await fetch(URL_ + '/healthz').then(r => r.ok, () => false); i++) {
  if (i > 200 || backend.exitCode !== null) throw new Error('backend not up, see ' + logFile)
  await sleep(200)
}
const api = async (method, route, body, headers = {}) => {
  const r = await fetch(URL_ + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) })
  return { status: r.status, text: await r.text() }
}
const values = []
const value = () => { const v = `synthetic-echo-${process.pid}-${values.length}`; values.push(v); return v }
const forms = v => [v, ...[0, 1, 2].map(i => Buffer.from('x'.repeat(i) + v).toString('base64').slice(i ? 4 : 0, -4))]

const seeded = await api('PUT', '/api/credentials', { anthropicApiKey: 'sk-test-proof' })
if (seeded.status >= 300) throw new Error('seeding: ' + seeded.text)
// Everything that has to be stored before writes are refused.
const pat = value()
const setup = async (...args) => { const r = await api(...args); if (r.status >= 300) throw new Error(`${args[1]}: ${r.status} ${r.text}`); return JSON.parse(r.text || 'null') }
await setup('POST', '/api/credentials/git-pats', { kind: 'gitlab', host: 'git.example.com', token: pat })
const session = await setup('POST', '/api/sessions', { mode: 'Interactive', agent: 'Claude', authMode: 'Subscription', title: 'echo' })
const token = JSON.parse(kubectl(['get', 'pod', `session-${session.id}`, '-o', 'json'])).spec.containers[0].env.find(e => e.name === 'AGENTHUB_CALLBACK_TOKEN').value

/** Refuses creating and replacing `resource` where `condition` holds, with a message made of `echo`. */
async function refusing(group, resource, condition, echo, probe, run, ns = NS) {
  kubectl(['apply', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [
    { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicy', metadata: { name: 'echo' }, spec: { failurePolicy: 'Fail',
      matchConstraints: { resourceRules: [{ apiGroups: [group], apiVersions: ['v1'], resources: [resource], operations: ['CREATE', 'UPDATE'] }] },
      matchConditions: [{ name: 'which', expression: `object.metadata.namespace == '${ns}' && ${condition}` }],
      validations: [{ expression: 'false', messageExpression: `'refused: ' + ${echo}`, reason: 'Forbidden' }] } },
    { apiVersion: 'admissionregistration.k8s.io/v1', kind: 'ValidatingAdmissionPolicyBinding', metadata: { name: 'echo' }, spec: { policyName: 'echo', validationActions: ['Deny'] } }] }))
  try {
    for (let i = 0; ; i++) {
      let answer = ''
      try { kubectl(['-n', ns, 'create', '--dry-run=server', '-f', '-'], JSON.stringify(probe)) } catch (e) { answer = String(e.stderr) }
      if (answer.includes('refused: ')) break
      if (i > 40) throw new Error('the policy did not take effect: ' + answer)
      await sleep(250)
    }
    await run()
  } finally {
    kubectl(['delete', 'validatingadmissionpolicy,validatingadmissionpolicybinding', 'echo', '--ignore-not-found'])
    await sleep(1500)
  }
}
async function refused(name, sent, write) {
  const before = fs.readFileSync(logFile, 'utf8').length
  const answer = await write()
  await sleep(300)
  const lines = fs.readFileSync(logFile, 'utf8').slice(before), found = text => sent.flatMap(forms).some(v => text.includes(v))
  check(answer.status >= 400, `${name}: refused`, `${answer.status} ${answer.text.slice(0, 200)}`)
  check(!found(answer.text), `${name}: answer (${answer.status})`)
  check(!found(lines), `${name}: log`)
  if (answer.status >= 500) check(/status 4\d\d|HttpOperationException 4\d\d/.test(lines), `${name}: the log names the status`)
}
const secretProbe = name => ({ apiVersion: 'v1', kind: 'Secret', metadata: { name }, stringData: { k: 'probe' } })
const secretEcho = "object.data.map(k, k + '=' + string(object.data[k])).join(',')"
const create = extra => api('POST', '/api/sessions', { mode: 'Interactive', agent: 'Claude', authMode: 'ApiKey', title: 'echo', ...extra })

await refusing('', 'secrets', 'true', secretEcho, secretProbe('probe'), async () => {
  const [key, git, login, stored, header] = [value(), value(), value(), value(), value()]
  await refused('credentials', [key], () => api('PUT', '/api/credentials', { anthropicApiKey: key }))
  await refused('git token', [git, pat], () => api('POST', '/api/credentials/git-pats', { kind: 'gitlab', host: 'gitlab.example.com', token: git }))
  await refused('provider login', [login], () => api('PUT', `/internal/sessions/${session.id}/claude-credentials`,
    { claudeAiOauth: { accessToken: login, refreshToken: login, expiresAt: Date.now() + 3600000, scopes: ['user:inference'] } }, { 'X-Agent-Token': token }))
  await refused('stored secret', [stored], () => api('POST', '/api/secrets', { name: 'THE_SECRET', delivery: 'env', value: stored }))
  await refused('session, MCP configuration', [header], () => create({ mcpConfigJson: JSON.stringify({ mcpServers: { x: { type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer ' + header } } } }) }))
})
await refusing('', 'secrets', "object.metadata.name.startsWith('gitcreds-')", secretEcho, secretProbe('gitcreds-probe'), () =>
  refused('session, git credentials', [pat], () => create({ repos: [{ url: 'https://git.example.com/a/b.git' }] })))
// Not a secret, and caught by nobody: the general path of an unhandled failure.
await refusing('batch', 'cronjobs', 'true', "object.spec.jobTemplate.spec.template.spec.containers[0].env.map(e, has(e.value) ? e.value : '').join(',')",
  { apiVersion: 'batch/v1', kind: 'CronJob', metadata: { name: 'probe' }, spec: { schedule: '0 3 * * *', jobTemplate: { spec: { template: { spec: { restartPolicy: 'Never', containers: [{ name: 'a', image: 'x', env: [{ name: 'A', value: 'b' }] }] } } } } } },
  async () => { const prompt = value(); await refused('schedule', [prompt], () => create({ mode: 'Scheduled', schedule: '0 3 * * *', prompt })) })

// Refusals of pods, which are explained to the person or agent that asked. The policy quotes the
// whole environment: the task, the callback token and the upload urls.
const podEcho = "object.spec.containers[0].env.map(e, '\"' + e.name + '\":\"' + (has(e.value) ? e.value : '') + '\"').join(',')"
const podProbe = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'probe' }, spec: { containers: [{ name: 'a', image: 'x', env: [{ name: 'A', value: 'b' }],
  securityContext: { allowPrivilegeEscalation: false, runAsNonRoot: true, runAsUser: 1000, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } } }] } }
const podValues = id => JSON.parse(kubectl(['get', 'pod', `session-${id}`, '-o', 'json'])).spec.containers[0].env
  .filter(e => /CALLBACK_TOKEN|URL|PROMPT/.test(e.name) && (e.value || '').length > 20 && !(e.value.startsWith('http') && !e.value.includes('?'))).map(e => e.value)
check(podValues(session.id).some(v => v.includes('X-Amz-Signature')) && podValues(session.id).includes(token), 'the pod carries upload urls and the callback token')
kubectl(['patch', 'pod', `session-${session.id}`, '--subresource=status', '--type=merge', '-p', JSON.stringify({ status: { phase: 'Running', podIP: '127.0.0.9' } })])
await setup('PATCH', `/api/sessions/${session.id}`, { memoryLimit: '3Gi' })
const clean = (text, sent) => !sent.flatMap(v => [v, ...forms(v)]).some(v => text.includes(v)) && !text.includes('X-Amz-') && !text.includes('refused: ')
await refusing('', 'pods', 'true', podEcho, podProbe, async () => {
  const prompt = value(), started = await create({ mode: 'Autonomous', prompt })
  const id = JSON.parse(started.text).id
  const one = await api('GET', `/api/sessions/${id}`), all = await api('GET', '/api/sessions')
  const reason = JSON.parse(one.text).failureReason || ''
  check(started.status === 200 && reason.startsWith("The cluster refused the session's pod: "), 'session pod: refused and explained', started.status + ' ' + reason)
  // The owner's own task is a field of the session; what counts is the explanation.
  check(clean(reason, [prompt]) && JSON.parse(all.text).every(s => clean(s.failureReason || '', [prompt, token])), 'session pod: reason in the session and the list')
  const applied = await api('POST', `/api/sessions/${session.id}/apply-resources`)
  check(applied.status === 409 && applied.text.includes('keeps running unchanged'), 'resource check: refused and explained', applied.status + ' ' + applied.text.slice(0, 200))
  check(clean(applied.text, [token, ...podValues(session.id)]), 'resource check: answer')
})
const helperNs = `${NS}-${session.id}`, helper = (name, env) => api('POST', `/internal/sessions/${session.id}/containers`, { name, image: 'docker.io/library/x:1', env }, { 'X-Agent-Token': token })
const first = await helper('first', { A: 'b' })
check(first.status === 200, 'helper container: runs without the policy', first.status + ' ' + first.text.slice(0, 200))
await refusing('', 'pods', 'true', podEcho, podProbe, async () => {
  const secret = value(), answer = await helper('second', { PASSWORD: secret })
  check(answer.status === 400 && answer.text.includes('the cluster refused the container'), 'helper container: refused and explained', answer.status + ' ' + answer.text.slice(0, 200))
  check(clean(answer.text, [secret]), 'helper container: answer')
}, helperNs)
check(clean(fs.readFileSync(logFile, 'utf8').replace(/refused: /g, ''), [...values.slice(1), token]), 'the whole log')

// What the support bundle would keep of this log.
const kept = execFileSync('python3', ['-B', '-c', `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('bundle', sys.argv[1]); bundle = importlib.util.module_from_spec(spec); spec.loader.exec_module(bundle)
print(json.dumps(bundle.logs_projection(open(sys.argv[2], errors='replace').readlines())))`,
  new URL('../../scripts/support-bundle.py', import.meta.url).pathname, logFile], { encoding: 'utf8' })
check(!values.flatMap(forms).some(v => kept.includes(v)), `support bundle keeps ${JSON.parse(kept).length} lines of this log, none with a value`)
console.log(`${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
