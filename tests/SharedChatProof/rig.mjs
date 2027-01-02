// The common part of proof.mjs and choices.mjs, see README.md. Real hubs, real PostgreSQL, real Socket Mode connection; Slack, Telegram and the cluster are stand-ins.
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'

export const [dll, olderDll, licenceKey] = process.argv.slice(2)
const { PROOF_DB, PSQL, WS_MODULE } = process.env
if (!licenceKey || !PROOF_DB || !PSQL || !WS_MODULE) {
  console.error('usage: PROOF_DB=… PSQL="psql …" WS_MODULE=<path of ws> node <script> <hub dll> <released hub dll> <licence-key.pem>'); process.exit(2)
}
const { WebSocketServer } = createRequire(import.meta.url)(WS_MODULE)
export const wait = ms => new Promise(ok => setTimeout(ok, ms))
const listen = (server, port) => new Promise(ok => server.listen(port, '127.0.0.1', ok))
const [psql, ...options] = PSQL.split(' ')
export const sql = text => execFileSync(psql, [...options, '-qAt', '-v', 'ON_ERROR_STOP=1'], { input: text, encoding: 'utf8' }).trim()
let failed = 0
export const finish = () => { console.log(failed ? `${failed} failed, logs in ${home}` : 'ALL PASS'); process.exit(failed ? 1 : 0) }
export const same = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${JSON.stringify(got)}${ok ? '' : ' instead of ' + JSON.stringify(want)}`) }
export async function until(what, test, ms = 15000) { for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (await test()) return; throw new Error('not seen: ' + what) }

// ------------------------------------------------------------------ sign-in and licence
const ISSUER = 'http://127.0.0.1:9493'
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'proof', use: 'sig', alg: 'RS256' }
const issuer = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(
  req.url === '/jwks' ? { keys: [jwk] } : { issuer: ISSUER, jwks_uri: `${ISSUER}/jwks`, authorization_endpoint: `${ISSUER}/auth`,
    token_endpoint: `${ISSUER}/token`, response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] })))
await listen(issuer, 9493)
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (head, claims, sign) => { const text = `${encode(head)}.${encode(claims)}`; return `${text}.${sign(Buffer.from(text)).toString('base64url')}` }
export const token = (user, claims) => { const now = Math.floor(Date.now() / 1000); return jwt({ alg: 'RS256', typ: 'JWT', kid: 'proof' },
  { iss: ISSUER, sub: `sub-${user}`, preferred_username: user, iat: now, nbf: now - 5, exp: now + 3600, ...claims }, text => crypto.sign('RSA-SHA256', text, privateKey)) }
export const licence = jwt({ alg: 'ES256', typ: 'JWT' }, { lid: crypto.randomUUID(), org: 'Example', email: 'billing@example.com', seats: 50,
  plan: 'subscription', validUntil: new Date(Date.now() + 864e5).toISOString() },
  text => crypto.sign('SHA256', text, { key: fs.readFileSync(licenceKey, 'utf8'), dsaEncoding: 'ieee-p1363' }))

// ------------------------------------------------------------------ Slack and Telegram behind a local TLS proxy
export const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-chat-proof-'))
const file = name => path.join(home, name)
const openssl = (...args) => execFileSync('openssl', args, { stdio: 'ignore' })
openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=proof', '-keyout', file('key.pem'), '-out', file('cert.pem'),
  '-addext', 'subjectAltName=DNS:slack.com,DNS:api.telegram.org')
export const at = name => `${name}@example.com`
export const people = {}, calls = [], sockets = new Set()
let counter = 0
// Both chats take about one message a second in a conversation and then ask to wait.
export const state = { slow: null, pause: 0 }, lastSent = {}, refused = []
const json = (res, value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
// The seconds to wait, or 0 when the message is taken.
function tooSoon(to, text) {
  const left = state.pause - (Date.now() - (lastSent[to] ?? 0))
  if (left > 0) { refused.push(text); return Math.ceil(left / 1000) }
  lastSent[to] = Date.now(); return 0
}
const outside = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'https://' + req.headers.host), method = url.pathname.split('/').pop()
  let text = ''; for await (const part of req) text += part
  const body = text && req.headers['content-type']?.includes('json') ? JSON.parse(text) : {}
  if (req.headers.host === 'slack.com') {
    if (method === 'apps.connections.open') return json(res, { ok: true, url: 'ws://127.0.0.1:9495/socket' })
    if (method === 'users.lookupByEmail') { const user = people[url.searchParams.get('email')]; return json(res, user ? { ok: true, user } : { ok: false, error: 'users_not_found' }) }
    if (method === 'users.info') { const user = Object.values(people).find(p => p.id === url.searchParams.get('user')); return json(res, user ? { ok: true, user } : { ok: false, error: 'user_not_found' }) }
    if (method === 'auth.test') return json(res, { ok: true, team_id: 'T1' })
    if (method === 'conversations.open') return json(res, { ok: true, channel: { id: 'D' + body.users } })
    if (state.slow && body.channel === state.slow) await wait(4000)
    const seconds = method === 'chat.postMessage' && tooSoon(body.channel, body.text)
    if (seconds) return void res.writeHead(429, { 'content-type': 'application/json', 'retry-after': seconds }).end('{"ok":false,"error":"ratelimited"}')
    const ts = body.ts ?? `1700000000.${String(++counter).padStart(6, '0')}`
    calls.push({ chat: 'slack', method, to: body.channel, text: body.text, ts, thread: body.thread_ts, user: body.user, body })
    return json(res, { ok: true, ts })
  }
  // Held open: an immediate answer would make the hub ask in a tight loop.
  if (method === 'getUpdates') return void setTimeout(() => json(res, { ok: true, result: [] }), 1500)
  const pause = method === 'sendMessage' && tooSoon(body.chat_id, body.text)
  if (pause) return void res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, parameters: { retry_after: pause } }))
  const id = body.message_id ?? ++counter
  calls.push({ chat: 'telegram', method, to: String(body.chat_id ?? ''), text: body.text, ts: String(id), body })
  json(res, { ok: true, result: { message_id: Number(id), username: 'proof_bot', id: 1 } })
})
const secure = tls.createServer({ key: fs.readFileSync(file('key.pem')), cert: fs.readFileSync(file('cert.pem')) }, socket => outside.emit('connection', socket))
const proxy = http.createServer((_, res) => res.writeHead(403).end())
proxy.on('connect', (req, socket) => {
  socket.on('error', () => { })
  // Nothing leaves this machine: every other address is refused.
  if (!['slack.com:443', 'api.telegram.org:443'].includes(req.url)) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
  socket.write('HTTP/1.1 200 OK\r\n\r\n'); secure.emit('connection', socket)
})
secure.on('tlsClientError', () => { }); await listen(proxy, 9494)
const wss = new WebSocketServer({ port: 9495, host: '127.0.0.1' })
wss.on('connection', ws => { ws.acks = new Set(); sockets.add(ws); ws.on('message', m => ws.acks.add(JSON.parse(m).envelope_id)); ws.on('close', () => sockets.delete(ws)) })
// Slack gives an event to one of the connections. The fence after it is acknowledged when the event was handled.
async function slackEvent(ws, type, payload) {
  const fence = crypto.randomUUID(); ws.send(JSON.stringify({ type, envelope_id: crypto.randomUUID(), payload })); ws.send(JSON.stringify({ type: 'noop', envelope_id: fence }))
  await until('the Slack event was handled', () => ws.acks.has(fence), 30000)
}
export const press = (ws, copy, user, action) => slackEvent(ws, 'interactive', { type: 'block_actions', user: { id: user },
  container: { channel_id: copy.to, message_ts: copy.ts }, actions: [{ action_id: 'shared:' + action }] })
export const say = (ws, copy, user, text) => slackEvent(ws, 'events_api', { event: { type: 'message', user, text, channel: copy.to, thread_ts: copy.ts, parent_user_id: 'UBOT' } })

// A cluster with nothing in it.
const cluster = http.createServer((req, res) => {
  const parts = new URL(req.url, 'http://x').pathname.split('/').filter(Boolean), named = parts.length > (parts[0] === 'api' ? 5 : 6)
  if (req.url.includes('watch=')) return void res.writeHead(200, { 'content-type': 'application/json' }).flushHeaders()
  if (named && req.method === 'GET') return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}')
  json(res, { kind: 'List', apiVersion: 'v1', metadata: { resourceVersion: '1' }, items: [] })
})
await listen(cluster, 9496)
fs.mkdirSync(file('.kube')); fs.writeFileSync(file('.kube/config'), `apiVersion: v1
kind: Config
clusters: [{name: none, cluster: {server: "http://127.0.0.1:9496"}}]
users: [{name: none, user: {token: unused}}]
contexts: [{name: none, context: {cluster: none, user: none}}]
current-context: none
`)

// ------------------------------------------------------------------ hubs
export async function start(hub, port, more = {}) {
  const api = 'http://127.0.0.1:' + port, log = fs.openSync(file(`hub-${port}.log`), 'a'), before = new Set(sockets)
  const child = spawn('dotnet', [hub], { stdio: ['ignore', log, log], env: { ...process.env, ASPNETCORE_ENVIRONMENT: 'Production', ASPNETCORE_URLS: api,
    HOME: home, KUBECONFIG: file('.kube/config'), SSL_CERT_FILE: file('cert.pem'), Oidc__Authority: ISSUER, Oidc__RequireHttpsMetadata: 'false',
    ConnectionStrings__Postgres: PROOF_DB, Ee__Admins: 'admin', AgentHub__CallbackBaseUrl: api, Browser__Enabled: 'false', FrontendOrigin: 'https://hub.example.com',
    AgentHub__ClaudeAgentImage: 'registry.example.com/a:proof', AgentHub__AgentImage: 'registry.example.com/a:proof',
    DataProtection__CertificatePem: fs.readFileSync(file('cert.pem'), 'utf8'), DataProtection__PrivateKeyPem: fs.readFileSync(file('key.pem'), 'utf8'),
    Ee__Slack__Enabled: 'true', Ee__Slack__BotToken: 'made-up', Ee__Slack__AppToken: 'made-up', Ee__Slack__Channel: 'CEVERYBODY',
    Chat__Telegram__Enabled: 'true', Chat__Telegram__BotToken: 'made-up', HTTPS_PROXY: 'http://127.0.0.1:9494', HTTP_PROXY: 'http://127.0.0.1:9494', NO_PROXY: '127.0.0.1,localhost', ...more } })
  const gone = new Promise(ok => child.once('exit', ok))
  const hubs = { api, socket: null, stop: async () => { child.kill('SIGTERM'); await gone } }
  process.once('exit', () => child.kill('SIGKILL'))
  await until('the hub on ' + port, () => { if (child.exitCode !== null || child.signalCode) throw new Error('the hub ended, see ' + home); return fetch(api + '/healthz').then(r => r.ok, () => false) }, 90000)
  if (sql("SELECT count(*) FROM information_schema.tables WHERE table_name='app_users'") !== '0') {
    await until('Slack connection', () => { hubs.socket = [...sockets].find(s => !before.has(s)); return hubs.socket }, 20000).catch(() => { })
  }
  return hubs
}
// dave's provider says nothing about the address, erin's reports it as not confirmed. From the first sign-in: a released
// hub may store it already, and a token without the claim keeps what an earlier one said.
export const claims = { dave: { email_verified: undefined }, erin: { email_verified: false } }
export async function call(hub, user, method, route, body) {
  const res = await fetch(hub.api + route, { method, headers: { authorization: 'Bearer ' + token(user, { email: at(user), email_verified: true, ...claims[user] }), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text(); let value = null; try { value = JSON.parse(text) } catch { }
  return { status: res.status, json: value }
}
export const callback = 'callback-token-of-the-session'
// The hub finds the session by its token, so each has its own.
export const callbackOf = id => id === 's1' ? callback : `${callback}-${id}`
export const agent = async (hub, route, body, id = 's1') => { const from = Date.now(); const res = await fetch(`${hub.api}/internal/sessions/${id}/${route}`, { method: 'POST', headers: { 'x-agent-token': callbackOf(id), 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, ms: Date.now() - from, json: await res.json().catch(() => null) } }
export const copies = from => calls.slice(from).filter(c => c.text?.startsWith('📨 Shared by alice'))
export const posted = from => copies(from).filter(c => /postMessage|sendMessage/.test(c.method))
export const edited = from => copies(from).filter(c => /update|editMessageText/.test(c.method))
export const notices = from => calls.slice(from).filter(c => c.method === 'chat.postEphemeral').map(c => c.text)
export const quiet = async () => { for (let n = -1; n !== calls.length;) { n = calls.length; await wait(2500) } }
export const share = (hub, name, role = 'Collaborator') => call(hub, 'alice', 'POST', '/api/ee/sessions/s1/shares/users', { recipient: name, role })
