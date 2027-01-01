// See README.md. A real hub, real token validation against a local issuer, real PostgreSQL.
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const [dll, licenceKey, olderDll] = process.argv.slice(2)
if (!dll || !licenceKey || !process.env.PROOF_DB) {
  console.error('usage: PROOF_DB=<empty database> node proof.mjs <hub dll> <licence-key.pem> [older hub dll]'); process.exit(2)
}
const ISSUER = 'http://127.0.0.1:9493', API = 'http://127.0.0.1:8493'
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'proof', use: 'sig', alg: 'RS256' }
const issuer = http.createServer((req, res) => {
  const body = req.url === '/jwks' ? { keys: [jwk] } : { issuer: ISSUER, jwks_uri: `${ISSUER}/jwks`,
    authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, response_types_supported: ['code'],
    subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
})
await new Promise(ok => issuer.listen(9493, '127.0.0.1', ok))
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (head, claims, sign) => { const text = `${encode(head)}.${encode(claims)}`; return `${text}.${sign(Buffer.from(text)).toString('base64url')}` }
const token = (user, claims) => { const now = Math.floor(Date.now() / 1000); return jwt({ alg: 'RS256', typ: 'JWT', kid: 'proof' },
  { iss: ISSUER, sub: `sub-${user}`, preferred_username: user, iat: now, nbf: now - 5, exp: now + 3600, ...claims },
  text => crypto.sign('RSA-SHA256', text, privateKey)) }
const licence = jwt({ alg: 'ES256', typ: 'JWT' }, { lid: crypto.randomUUID(), org: 'Example', email: 'billing@example.com', seats: 50,
  plan: 'subscription', validUntil: new Date(Date.now() + 864e5).toISOString() },
  text => crypto.sign('SHA256', text, { key: fs.readFileSync(licenceKey, 'utf8'), dsaEncoding: 'ieee-p1363' }))

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'address-proof-'))
fs.mkdirSync(path.join(home, '.kube'))
fs.writeFileSync(path.join(home, '.kube/config'), `apiVersion: v1
kind: Config
clusters: [{name: none, cluster: {server: "https://127.0.0.1:1"}}]
users: [{name: none, user: {token: unused}}]
contexts: [{name: none, context: {cluster: none, user: none}}]
current-context: none
`)
const cert = path.join(home, 'cert.pem'), key = path.join(home, 'key.pem')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=proof', '-keyout', key, '-out', cert], { stdio: 'ignore' })
async function run(hub, steps) {
  const log = fs.openSync(path.join(home, 'hub.log'), 'a')
  const child = spawn('dotnet', [hub], { stdio: ['ignore', log, log], env: { ...process.env, ASPNETCORE_ENVIRONMENT: 'Production',
    ASPNETCORE_URLS: API, HOME: home, KUBECONFIG: path.join(home, '.kube/config'), Oidc__Authority: ISSUER, Oidc__RequireHttpsMetadata: 'false',
    ConnectionStrings__Postgres: process.env.PROOF_DB, Ee__Admins: 'admin', AgentHub__CallbackBaseUrl: API, Browser__Enabled: 'false',
    AgentHub__ClaudeAgentImage: 'registry.example.com/a:proof', AgentHub__AgentImage: 'registry.example.com/a:proof',
    DataProtection__CertificatePem: fs.readFileSync(cert, 'utf8'), DataProtection__PrivateKeyPem: fs.readFileSync(key, 'utf8'),
    Ee__Slack__Enabled: 'true', Ee__Slack__BotToken: 'made-up', Ee__Slack__Channel: 'CEVERYBODY',
    // Nothing leaves this machine: every outside address goes to a proxy that does not exist.
    HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' } })
  try {
    for (let i = 0; ; i++) {
      if (child.exitCode !== null || child.signalCode || i > 180) throw new Error('the hub did not start, see ' + path.join(home, 'hub.log'))
      if (await fetch(API + '/healthz').then(r => r.ok, () => false)) break
      await new Promise(ok => setTimeout(ok, 500))
    }
    await steps()
  } finally { if (child.exitCode === null && !child.signalCode) { const gone = new Promise(ok => child.once('exit', ok)); child.kill('SIGTERM'); await gone } }
}
async function call(user, claims, method, route, body) {
  const res = await fetch(API + route, { method, headers: { authorization: 'Bearer ' + token(user, claims), 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  const text = await res.text(); let json = null; try { json = JSON.parse(text) } catch { }
  return { status: res.status, json }
}
let failed = 0
const same = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${JSON.stringify(got)}${ok ? '' : ' instead of ' + JSON.stringify(want)}`) }
const signIn = (user, claims) => call(user, claims, 'GET', '/api/slack/me')
const states = async () => Object.fromEntries((await call('admin', {}, 'GET', '/api/admin/overview')).json.users.filter(u => u.email).map(u => [u.owner, u.emailVerified ?? null]).sort())
let project
const found = async query => (await call('admin', {}, 'GET', `/api/ee/projects/${project}/shares/recipients?query=${encodeURIComponent(query)}`)).json.users.map(u => [u.username, u.foundBy ?? null])
const at = name => `${name}@example.com`

await run(dll, async () => {
  same('licence accepted', (await call('admin', {}, 'POST', '/api/admin/license', { token: licence })).status, 200)
  project = (await call('admin', {}, 'POST', '/api/projects', { name: 'Shop' })).json.id
  const claims = { yes: true, no: false, 'text-yes': 'true', 'text-no': 'false', 'capital-no': 'False', silent: undefined }
  for (const [user, email_verified] of Object.entries(claims)) await signIn(user, { email: at(user), email_verified })
  same('states', await states(), { 'capital-no': false, no: false, silent: null, 'text-no': false, 'text-yes': true, yes: true })
  same('found: confirmed', await found(at('yes')), [['yes', null]])
  same('found: provider silent', await found(at('silent')), [['silent', 'address']])
  for (const user of ['no', 'text-no', 'capital-no']) same(`found by address: ${user}`, await found(at(user)), [])
  same('found by username', await found('text-no'), [['text-no', null]])

  const first = await signIn('first', { email: at('both'), email_verified: false })
  same('Slack, not confirmed', [first.json.emailProblem, first.json.connected], ['unconfirmed', false])
  same('Slack, the other account with this address', (await signIn('second', { email: at('both'), email_verified: true })).json.emailProblem, null)
  same('Slack, unknown beside confirmed', (await signIn('third', { email: at('both') })).json.emailProblem, 'shared')
  same('Slack, confirmed beside unknown', (await signIn('second', { email: at('both') })).json.emailProblem, null)
  same('found: only the confirmed one', await found(at('both')), [['second', null]])
  await signIn('fourth', { email: at('both'), email_verified: true })
  same('Slack, two confirmed', (await signIn('second', { email: at('both') })).json.emailProblem, 'shared')
  await signIn('display', { email: at('display'), email_verified: false, name: at('silent') })
  same('found: a name that looks like the address', (await found(at('silent'))).sort(), [['display', 'name'], ['silent', 'address']])
})
if (olderDll) await run(olderDll, async () => {
  await call('silent', { email: at('silent') }, 'GET', '/api/projects'); await call('late', { email: at('late') }, 'GET', '/api/projects')
  await call('text-yes', { email: at('moved'), email_verified: true }, 'GET', '/api/projects'); await call('capital-no', { email: at('moved-too') }, 'GET', '/api/projects')
  same('an older hub on the changed table', (await call('admin', {}, 'GET', '/api/admin/overview')).json.users.some(u => u.owner === 'late'), true)
})
// A hub stores an address at most every five minutes, so the next token needs a restart.
await run(dll, async () => {
  if (olderDll) {
    const left = await states()
    same('addresses changed by the older hub', [left['text-yes'], left['capital-no']], [null, null])
    await signIn('text-yes', { email: at('moved') }); same('and after a sign-in without the claim', (await states())['text-yes'], null)
  }
  await signIn('no', { email: at('no') }); await signIn('text-no', {}); await signIn('yes', { email: at('new') }); await signIn('silent', { email: at('silent'), email_verified: true })
  const now = await states()
  same('same address, claim missing', now.no, false); same('token without an address', now['text-no'], false)
  same('new address, claim missing', now.yes, null); same('confirmed later', now.silent, true)
})
issuer.close(); issuer.closeAllConnections()
console.log(failed ? `${failed} failed` : 'ALL PASS'); process.exit(failed ? 1 : 0)
