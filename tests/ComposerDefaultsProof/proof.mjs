import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import newTask from '../new-task.cjs'

const [branchDll] = process.argv.slice(2)
if (!branchDll) { console.error('usage: node proof.mjs <branch dll>'); process.exit(2) }
const ISSUER = 'http://127.0.0.1:9492'
const API = 'http://127.0.0.1:8080'
const DB = process.env.PROOF_DB || 'Host=127.0.0.1;Port=54329;Username=postgres;Database=proof606'

// --- A minimal OIDC issuer: discovery and JWKS, tokens signed with a key that exists only here.
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'proof', use: 'sig', alg: 'RS256' }
const issuer = http.createServer((req, res) => {
  const body = req.url === '/.well-known/openid-configuration'
    ? { issuer: ISSUER, jwks_uri: `${ISSUER}/jwks`, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`,
        response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] }
    : req.url === '/jwks' ? { keys: [jwk] } : null
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? {}))
})
await new Promise(r => issuer.listen(9492, '127.0.0.1', r))

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url')
function token(user) {
  const now = Math.floor(Date.now() / 1000)
  const head = b64({ alg: 'RS256', typ: 'JWT', kid: 'proof' })
  const claims = b64({ iss: ISSUER, sub: `sub-${user}`, preferred_username: user, email: `${user}@example.com`,
    name: user, iat: now, nbf: now - 5, exp: now + 3600 })
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${claims}`), privateKey).toString('base64url')
  return `${head}.${claims}.${sig}`
}

const kubeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-'))
fs.mkdirSync(path.join(kubeDir, '.kube'))
fs.copyFileSync(process.env.PROOF_KUBECONFIG, path.join(kubeDir, '.kube', 'config'))

// The backend refuses to start without a data-protection certificate; a throwaway one will do.
const dpCert = path.join(kubeDir, 'dp-cert.pem'), dpKey = path.join(kubeDir, 'dp-key.pem')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=proof606',
  '-keyout', dpKey, '-out', dpCert], { stdio: 'ignore' })

function start(dll, admins, log) {
  const env = { ...process.env, ASPNETCORE_ENVIRONMENT: 'Production', ASPNETCORE_URLS: API,
    HOME: kubeDir, KUBECONFIG: path.join(kubeDir, '.kube', 'config'),
    Oidc__Authority: ISSUER, Oidc__RequireHttpsMetadata: 'false',
    ConnectionStrings__Postgres: DB, Ee__Admins: admins,
    AgentHub__AgentPort: '7699', S3__ServiceUrl: 'http://127.0.0.1:3910', S3__Region: 'local',
    S3__Bucket: 'proof', S3__AccessKey: 'local', S3__SecretKey: crypto.randomUUID(),
    AgentHub__Namespace: namespace, AgentHub__CallbackBaseUrl: API,
    AgentHub__ClaudeAgentImage: 'registry.example.com/agent-claude:proof',
    AgentHub__AgentImage: 'registry.example.com/agent:proof', Browser__Enabled: 'false',
    DataProtection__CertificatePem: fs.readFileSync(dpCert, 'utf8'), DataProtection__PrivateKeyPem: fs.readFileSync(dpKey, 'utf8') }
  for (const k of ['Auth__InsecureDevMode', 'Auth__ApiKey', 'Auth__ApiKeyOwner']) delete env[k]
  const out = fs.openSync(log, 'w')
  return spawn(process.env.DOTNET || 'dotnet', [dll], { env, stdio: ['ignore', out, out] })
}
async function healthy(child) {
  for (let i = 0; i < 180; i++) {
    // An unhandled exception aborts the process: exitCode stays null and signalCode is set.
    if (exited(child)) throw new Error(`backend exited ${child.exitCode ?? child.signalCode}`)
    try { if ((await fetch(`${API}/healthz`)).ok) return } catch { }
    await new Promise(r => setTimeout(r, 500))
  }
  throw new Error('backend not healthy')
}
const exited = child => child.exitCode !== null || child.signalCode !== null
async function stop(child) {
  if (exited(child)) return
  const gone = new Promise(r => child.once('exit', r))
  child.kill('SIGTERM')
  await gone
}
const call = async (user, method, p, body) => {
  const res = await fetch(API + p, { method, headers: { authorization: `Bearer ${token(user)}`,
    ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  let json = null; try { json = await res.json() } catch { }
  return { status: res.status, json }
}

const namespace = 'composer-' + crypto.randomBytes(5).toString('hex')
const kube = (...args) => execFileSync('kubectl', ['--kubeconfig', process.env.PROOF_KUBECONFIG,
  '-n', namespace, ...args], { encoding: 'utf8' })
assert.match(kube('config', 'view', '--minify', '-o', 'jsonpath={.clusters[0].cluster.server}'), /^https:\/\/127\.0\.0\.1:/)
kube('create', 'namespace', namespace)
const child = start(branchDll, 'owner', path.join(kubeDir, 'backend.log'))
let page, browser
try {
  kube('create', 'sa', 'agenthub-agent')
  const accounts = ['Work', 'Home'].map((label, i) => ({
    id: i ? 'home0002' : 'work0001', label, identity: { email: label.toLowerCase() + '@example.com' }, isDefault: !i
  }))
  const owner = crypto.createHash('sha256').update('owner').digest('hex').slice(0, 16)
  kube('create', 'secret', 'generic', 'claude-u-' + owner, '--from-literal=accounts.json=' + JSON.stringify(accounts),
    ...accounts.map(a => '--from-literal=' + a.id + '.credentials.json={}'))
  await healthy(child)
  const create = async (choice, expected) => {
    const result = await call('owner', 'POST', '/api/sessions', {
      title: 'Composer proof', agent: 'Claude', authMode: 'Subscription', mode: 'Interactive', autoApprove: choice
    })
    assert.equal(result.status, 200)
    assert.equal(result.json.autoApprove, expected)
    const pod = 'session-' + result.json.id
    const spec = JSON.parse(kube('get', 'pod', pod, '-o', 'json')).spec
    assert.equal(spec.containers[0].env.find(e => e.name === 'AGENTHUB_AUTO_APPROVE').value, expected ? '1' : '0')
    return result.json.id
  }
  const id = await create(undefined, true)
  await create(false, false)
  kube('patch', 'pod', 'session-' + id, '--subresource=status', '--type=merge', '-p',
    JSON.stringify({ status: { phase: 'Running', podIP: '127.0.0.2' } }))
  const defaults = '/api/session-defaults'
  assert.equal((await call('member', 'PUT', defaults, { autoApprove: false })).status, 403)
  browser = await chromium.connectOverCDP(process.env.CDP)
  page = browser.contexts()[0].pages()[0]
  await page.setViewportSize({ width: 1440, height: 900 })
  const url = process.env.UI
  await page.goto(url + '/api/config')
  const cfg = await (await fetch(API + '/api/config')).json()
  await page.evaluate(({ cfg, access_token }) => localStorage.setItem('oidc.user:' + cfg.authority + ':' + cfg.clientId,
    JSON.stringify({ access_token, token_type: 'Bearer', profile: { sub: 'sub-owner', preferred_username: 'owner' },
      expires_at: Math.floor(Date.now() / 1000) + 3600 })), { cfg, access_token: token('owner') })
  await page.goto(url + '/s/' + id)
  const chip = page.locator('[data-workspace-composer] [data-session-account]')
  await page.locator('[data-model-switch] + select[data-session-account]').waitFor()
  assert.match(await chip.getAttribute('title'), /work@example.com/)
  assert.equal(await chip.inputValue(), 'work0001')
  await page.locator('[data-auto-approve-state][data-on=true]').waitFor()
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 })
    assert.ok(await chip.isVisible())
    assert.ok((await chip.boundingBox()).width >= 60)
    assert.ok((await page.locator('[data-model-switch]').boundingBox()).width >= 60)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (process.env.OUT) await page.screenshot({ path: path.join(process.env.OUT, 'composer-' + width + '.png') })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await chip.selectOption('home0002')
  await page.locator('[data-account-confirm]').waitFor()
  await page.locator('[data-account-cancel]').click()
  await page.goto(url + '/settings/session-defaults')
  await page.locator('section select').selectOption('false')
  await page.getByText('Auto-approve off', { exact: true }).waitFor()
  await create(undefined, false)
  await create(true, true)
  assert.equal((await call('owner', 'GET', '/api/sessions')).json.find(s => s.id === id).autoApprove, true)
  await newTask.openNewTask(page, { details: true })
  const box = page.locator('[data-new-auto-approve]:enabled')
  await box.waitFor()
  assert.equal(await box.isChecked(), false)
  await box.check()
  await page.locator('[data-advanced]').click()
  await page.getByLabel(/Run as root/).check()
  await page.getByText(/lets the agent run any command as root/).waitFor()
  assert.equal((await call('owner', 'PUT', defaults, { autoApprove: null })).json.autoApprove, true)
  console.log('PASS account, confirmation, viewport widths, defaults, access, pod flags, existing session and root warning')
} finally {
  await page?.goto('about:blank')
  await browser?.close()
  await stop(child)
  issuer.close()
  kube('delete', 'namespace', namespace, '--wait=false')
}
