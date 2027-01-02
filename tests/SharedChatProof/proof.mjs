// See README.md. Real hubs, real PostgreSQL, real Socket Mode connection; Slack, Telegram and the cluster are stand-ins.
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'

const [dll, olderDll, licenceKey] = process.argv.slice(2)
const { PROOF_DB, PSQL, WS_MODULE } = process.env
if (!licenceKey || !PROOF_DB || !PSQL || !WS_MODULE) {
  console.error('usage: PROOF_DB=… PSQL="psql …" WS_MODULE=<path of ws> node proof.mjs <hub dll> <released hub dll> <licence-key.pem>'); process.exit(2)
}
const { WebSocketServer } = createRequire(import.meta.url)(WS_MODULE)
const wait = ms => new Promise(ok => setTimeout(ok, ms))
const listen = (server, port) => new Promise(ok => server.listen(port, '127.0.0.1', ok))
const sql = text => execFileSync('sh', ['-c', `${PSQL} -qAt -v ON_ERROR_STOP=1`], { input: text, encoding: 'utf8' }).trim()
let failed = 0
const same = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${JSON.stringify(got)}${ok ? '' : ' instead of ' + JSON.stringify(want)}`) }
async function until(what, test, ms = 15000) { for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (await test()) return; throw new Error('not seen: ' + what) }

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
const token = (user, claims) => { const now = Math.floor(Date.now() / 1000); return jwt({ alg: 'RS256', typ: 'JWT', kid: 'proof' },
  { iss: ISSUER, sub: `sub-${user}`, preferred_username: user, iat: now, nbf: now - 5, exp: now + 3600, ...claims }, text => crypto.sign('RSA-SHA256', text, privateKey)) }
const licence = jwt({ alg: 'ES256', typ: 'JWT' }, { lid: crypto.randomUUID(), org: 'Example', email: 'billing@example.com', seats: 50,
  plan: 'subscription', validUntil: new Date(Date.now() + 864e5).toISOString() },
  text => crypto.sign('SHA256', text, { key: fs.readFileSync(licenceKey, 'utf8'), dsaEncoding: 'ieee-p1363' }))

// ------------------------------------------------------------------ Slack and Telegram behind a local TLS proxy
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-chat-proof-'))
const file = name => path.join(home, name)
const openssl = (...args) => execFileSync('openssl', args, { stdio: 'ignore' })
openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=proof', '-keyout', file('key.pem'), '-out', file('cert.pem'),
  '-addext', 'subjectAltName=DNS:slack.com,DNS:api.telegram.org')
const at = name => `${name}@example.com`
const people = {}, calls = [], sockets = new Set(), updates = []
let polls = [], counter = 0, updateId = 1, slow = null
const json = (res, value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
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
    if (slow && body.channel === slow) await wait(4000)
    const ts = body.ts ?? `1700000000.${String(++counter).padStart(6, '0')}`
    calls.push({ chat: 'slack', method, to: body.channel, text: body.text, ts, thread: body.thread_ts, user: body.user, body })
    return json(res, { ok: true, ts })
  }
  if (method === 'getUpdates') {
    const offset = Number(url.searchParams.get('offset') || 0), due = updates.filter(u => u.update_id >= offset)
    if (due.length) return json(res, { ok: true, result: due })
    const timer = setTimeout(() => json(res, { ok: true, result: [] }), 1500); polls.push(timer); return
  }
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
const press = (ws, copy, user, action) => slackEvent(ws, 'interactive', { type: 'block_actions', user: { id: user },
  container: { channel_id: copy.to, message_ts: copy.ts }, actions: [{ action_id: 'shared:' + action }] })
const say = (ws, copy, user, text) => slackEvent(ws, 'events_api', { event: { type: 'message', user, text, channel: copy.to, thread_ts: copy.ts, parent_user_id: 'UBOT' } })

// A cluster with nothing in it.
const cluster = http.createServer((req, res) => {
  const parts = new URL(req.url, 'http://x').pathname.split('/').filter(Boolean), named = parts.length > (parts[0] === 'api' ? 5 : 6) - 1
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
async function start(hub, port) {
  const api = 'http://127.0.0.1:' + port, log = fs.openSync(file(`hub-${port}.log`), 'a'), before = new Set(sockets)
  const child = spawn('dotnet', [hub], { stdio: ['ignore', log, log], env: { ...process.env, ASPNETCORE_ENVIRONMENT: 'Production', ASPNETCORE_URLS: api,
    HOME: home, KUBECONFIG: file('.kube/config'), SSL_CERT_FILE: file('cert.pem'), Oidc__Authority: ISSUER, Oidc__RequireHttpsMetadata: 'false',
    ConnectionStrings__Postgres: PROOF_DB, Ee__Admins: 'admin', AgentHub__CallbackBaseUrl: api, Browser__Enabled: 'false', FrontendOrigin: 'https://hub.example.com',
    AgentHub__ClaudeAgentImage: 'registry.example.com/a:proof', AgentHub__AgentImage: 'registry.example.com/a:proof',
    DataProtection__CertificatePem: fs.readFileSync(file('cert.pem'), 'utf8'), DataProtection__PrivateKeyPem: fs.readFileSync(file('key.pem'), 'utf8'),
    Ee__Slack__Enabled: 'true', Ee__Slack__BotToken: 'made-up', Ee__Slack__AppToken: 'made-up', Ee__Slack__Channel: 'CEVERYBODY',
    Chat__Telegram__Enabled: 'true', Chat__Telegram__BotToken: 'made-up', HTTPS_PROXY: 'http://127.0.0.1:9494', HTTP_PROXY: 'http://127.0.0.1:9494', NO_PROXY: '127.0.0.1,localhost' } })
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
const claims = { dave: { email_verified: undefined }, erin: { email_verified: false } }
async function call(hub, user, method, route, body) {
  const res = await fetch(hub.api + route, { method, headers: { authorization: 'Bearer ' + token(user, { email: at(user), email_verified: true, ...claims[user] }), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text(); let value = null; try { value = JSON.parse(text) } catch { }
  return { status: res.status, json: value }
}
const callback = 'callback-token-of-the-session'
const agent = async (hub, route, body) => { const from = Date.now(); const res = await fetch(`${hub.api}/internal/sessions/s1/${route}`, { method: 'POST', headers: { 'x-agent-token': callback, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, ms: Date.now() - from, json: await res.json().catch(() => null) } }
const copies = from => calls.slice(from).filter(c => c.text?.startsWith('📨 Shared by alice'))
const posted = from => copies(from).filter(c => /postMessage|sendMessage/.test(c.method))
const edited = from => copies(from).filter(c => /update|editMessageText/.test(c.method))
const notices = from => calls.slice(from).filter(c => c.method === 'chat.postEphemeral').map(c => c.text)
const quiet = async () => { for (let n = -1; n !== calls.length;) { n = calls.length; await wait(2500) } }
const share = (hub, name, role = 'Collaborator') => call(hub, 'alice', 'POST', '/api/ee/sessions/s1/shares/users', { recipient: name, role })

// 1. The released hub: bob and carol have their share and an open decision before the update.
let old = await start(olderDll, 8495)
await call(old, 'admin', 'POST', '/api/admin/license', { token: licence })
await old.stop(); old = await start(olderDll, 8495)
for (const name of ['alice', 'bob', 'carol', 'dave', 'vera', 'erin']) {
  await call(old, name, 'GET', '/api/projects'); people[at(name)] = { id: 'U' + name.toUpperCase(), team_id: 'T1', profile: { email: at(name) } }
}
sql(`INSERT INTO sessions (id, owner, title, mode, claude_session_id, agent_session_id, callback_token) VALUES ('s1','alice','Fix the shop','Interactive','c1','c1','${callback}');
UPDATE app_users SET telegram_chat_id='22' WHERE owner='carol'; UPDATE app_users SET slack_channel='CPUBLIC' WHERE owner='bob'`)
for (const name of ['bob', 'carol', 'dave', 'erin']) same(`share with ${name}`, (await share(old, name)).status < 300, true)
await share(old, 'vera', 'Viewer')
await agent(old, 'decisions', { question: 'Asked before the update?', options: ['Yes'], allowText: false })
await quiet()
same('released hub: copies', posted(0).map(c => [c.chat, c.to]), [['telegram', '22']])

// 2. The update: one new hub beside the released one.
let mark = calls.length
const a = await start(dll, 8493)
await quiet()
same('the update itself sends nothing', copies(mark).length, 0)
// A hub from before 1.49 does not store whether an address is confirmed; the next request does.
for (const name of ['alice', 'bob', 'carol', 'vera', 'dave', 'erin']) await call(a, name, 'GET', '/api/projects')
for (const [name, want] of [['bob', [['telegram', 'unlinked'], ['slack', null]]], ['carol', [['telegram', null], ['slack', null]]], ['dave', [['telegram', 'unlinked'], ['slack', 'unconfirmed']]], ['erin', [['telegram', 'unlinked'], ['slack', 'unconfirmed']]]])
  same(`where ${name} gets messages`, (await call(a, name, 'GET', '/api/sessions/shared/chats')).json.map(c => [c.chat, c.problem ?? null]), want)

mark = calls.length
const open = (await agent(old, 'decisions', { question: 'Which colour?', options: ['Red', 'Blue'], allowText: true })).json.id
await quiet(); same('asked at the released hub', posted(mark).map(c => [c.chat, c.to]), [['telegram', '22']])
mark = calls.length
const second = (await agent(a, 'decisions', { question: `Deploy with ${callback}?`, options: ['Now', 'Later'], allowText: true })).json.id
await quiet()
const sent = posted(mark)
same('asked at the new hub', sent.map(c => [c.chat, c.to]).sort(), [['slack', 'DUBOB'], ['slack', 'DUCAROL'], ['telegram', '22']])
same('the secret is masked', [sent.some(c => JSON.stringify(c.body).includes(callback)), sent.every(c => c.text.includes('Deploy with '))], [false, true])
same('bob is told why', sent.find(c => c.to === 'DUBOB').text.includes('alice shared this session with you'), true)
const bob = sent.find(c => c.to === 'DUBOB'), carol = sent.find(c => c.to === 'DUCAROL')
// Answered at the released hub: its edits do not touch the Slack copies, and nobody can answer a second time.
mark = calls.length
same('answered at the released hub', (await call(old, 'alice', 'POST', `/api/decisions/${second}/answer`, { option: 0 })).status, 200)
await quiet(); same('the released hub edits only what it knows', edited(mark).map(c => c.chat), ['telegram'])
await press(a.socket, bob, 'UBOB', '1'); same('a late press', notices(mark), [':information_source: Already answered by alice.'])
await old.stop()

// 3. Two new hubs. Answers at the same moment from Slack at both, and from the web app.
const b = await start(dll, 8494)
for (let round = 1; round <= 10; round++) {
  mark = calls.length
  const id = (await agent(round % 2 ? a : b, 'decisions', { question: `Round ${round}?`, options: ['One', 'Two'], allowText: true })).json.id
  await until('three copies', () => posted(mark).length === 3); await wait(300)
  const copy = to => posted(mark).find(c => c.to === to)
  // Later each round, so that each of the three comes first some time.
  const web = wait(round * 8).then(() => call(b, 'alice', 'POST', `/api/decisions/${id}/answer`, { text: 'Web' }))
  await Promise.all([press(a.socket, copy('DUBOB'), 'UBOB', '0'), say(b.socket, copy('DUCAROL'), 'UCAROL', 'Mine'), web])
  await until('every copy closed', () => edited(mark).length === 3)
  const [answer, by] = sql(`SELECT answer || '|' || answered_by FROM decision_requests WHERE id='${id}'`).split('|')
  const ok = notices(mark).filter(t => t.includes('Answer accepted')).length + ((await web).status === 200 ? 1 : 0)
  same(`round ${round}: ${by}`, [ok, { bob: 'One', carol: 'Mine', alice: 'Web' }[by] === answer, edited(mark).every(c => c.text.includes(`by ${by} via`))], [1, true, true])
}

// 4. A slow conversation delays neither the agent's hook nor the others; a long answer stays in one thread.
mark = calls.length; slow = 'DUBOB'
const hook = await agent(a, 'notify', { event: 'finished', message: Array.from({ length: 700 }, (_, i) => `line ${i} <b>`).join('\n') })
same('the hook is answered at once', [hook.status, hook.ms < 1000], [204, true])
await until('carol has hers', () => posted(mark).some(c => c.to === 'DUCAROL')); same('before bob', posted(mark).some(c => c.to === 'DUBOB'), false)
slow = null; await quiet()
const parts = posted(mark).filter(c => c.to === 'DUBOB')
same('parts', [parts.length > 2, parts.slice(1).every(p => p.thread === parts[0].ts && !p.body.blocks), parts.every(p => p.text.length <= 3000), (parts.map(p => p.text).join('\n').match(/line \d+ &lt;b&gt;/g) ?? []).length], [true, true, true, 700])

// 5. What ends a copy.
const ask = async name => { const from = calls.length; const id = (await agent(a, 'decisions', { question: name, options: ['Yes'], allowText: true })).json.id; await quiet(); return { id, list: posted(from) } }
const pending = id => sql(`SELECT status FROM decision_requests WHERE id='${id}'`)
const invalid = ':information_source: This message is no longer valid.'
let one = await ask('Somebody else presses?'); mark = calls.length
await press(a.socket, one.list.find(c => c.to === 'DUBOB'), 'UVERA', '0'); same('another person', [notices(mark), pending(one.id)], [[invalid], 'pending'])
await call(a, 'alice', 'DELETE', '/api/ee/sessions/s1/shares/users/bob'); mark = calls.length
await press(b.socket, one.list.find(c => c.to === 'DUBOB'), 'UBOB', '0'); await say(a.socket, one.list.find(c => c.to === 'DUBOB'), 'UBOB', 'Yes'); same('share removed', [notices(mark), pending(one.id)], [[invalid, invalid], 'pending'])
await share(a, 'bob'); mark = calls.length
await press(b.socket, one.list.find(c => c.to === 'DUBOB'), 'UBOB', '0'); same('shared again: the old copy stays closed', [notices(mark), pending(one.id)], [[invalid], 'pending'])
one = await ask('After sharing again?'); same('and a new one arrives', one.list.some(c => c.to === 'DUBOB'), true)
sql("UPDATE app_users SET email_verified=false WHERE owner='bob'"); mark = calls.length
await press(b.socket, one.list.find(c => c.to === 'DUBOB'), 'UBOB', '0'); same('address no longer confirmed', [notices(mark), pending(one.id)], [[invalid], 'pending'])
one = await ask('Without bob?'); same('no copy either', one.list.some(c => c.to === 'DUBOB'), false)
await press(a.socket, one.list.find(c => c.to === 'DUCAROL'), 'UCAROL', 'off'); one = await ask('Carol is off'); same('turned off in Slack, quiet in both chats', one.list.length, 0)
same('never in a channel', copies(0).filter(c => c.chat === 'slack' && !/^DU(BOB|CAROL)$/.test(c.to)).length, 0)
same('never to Viewer, silent or unconfirmed', copies(0).some(c => /VERA|DAVE|ERIN/.test(c.to)), false)
void open
await a.stop(); await b.stop()
console.log(failed ? `${failed} failed, logs in ${home}` : 'ALL PASS'); process.exit(failed ? 1 : 0)
