// See README.md. Real hub, real PostgreSQL, real signal-cli-rest-api. Only signal-cli behind it is a stand-in, because
// sending needs a registered phone number.
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const [dll, service] = process.argv.slice(2)
const { PROOF_DB, PSQL } = process.env
if (!service || !PROOF_DB || !PSQL) { console.error('usage: PROOF_DB=… PSQL="psql …" node proof.mjs <hub dll> <signal-cli-rest-api>'); process.exit(2) }
const BOT = '+15550000000', ALICE = '+15550000001'
const wait = ms => new Promise(ok => setTimeout(ok, ms))
const listen = (server, port) => new Promise(ok => server.listen(port, '127.0.0.1', ok))
const sql = text => execFileSync('sh', ['-c', `${PSQL} -qAt -v ON_ERROR_STOP=1`], { input: text, encoding: 'utf8' }).trim()
let failed = 0
const same = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${JSON.stringify(got)}${ok ? '' : ' instead of ' + JSON.stringify(want)}`) }
async function until(what, test, ms = 15000) { for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (await test()) return; throw new Error('not seen: ' + what) }
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-proof-')), file = name => path.join(home, name)

// ------------------------------------------------------------------ signal-cli's JSON-RPC socket
const requests = []; let socket = null, clock = 1752900000000
await listen(net.createServer(s => {
  socket = s; let rest = ''; s.on('error', () => { })
  s.on('data', data => {
    rest += data; const lines = rest.split('\n'); rest = lines.pop()
    for (const { id, method, params } of lines.map(l => JSON.parse(l))) {
      const timestamp = ++clock; requests.push({ method, params, timestamp })
      s.write(JSON.stringify({ jsonrpc: '2.0', id, result: { timestamp, results: [{ recipientAddress: { number: ALICE }, type: 'SUCCESS' }] } }) + '\n')
    }
  })
}), 9601)
const receive = dataMessage => { const timestamp = ++clock; socket.write(JSON.stringify({ jsonrpc: '2.0', method: 'receive', params: { account: BOT,
  envelope: { source: ALICE, sourceNumber: ALICE, sourceUuid: crypto.randomUUID(), sourceName: 'Alice', sourceDevice: 1, timestamp, dataMessage: { timestamp, message: null, ...dataMessage } } } }) + '\n') }
const sent = from => requests.slice(from).map(r => r.params.message)

// ------------------------------------------------------------------ the real service and a cluster with nothing in it
fs.writeFileSync(file('jsonrpc2.yml'), 'config:\n  <multi-account>:\n    tcp_port: 9601\n    fifo_pathname: unused\n')
const log = name => fs.openSync(file(name), 'a'), children = []
process.once('exit', () => children.forEach(c => c.kill('SIGKILL')))
const run = (name, command, args, env) => { const out = log(name + '.log'); const c = spawn(command, args, { stdio: ['ignore', out, out], env: { ...process.env, HOME: home, ...env } }); children.push(c); return c }
run('service', service, [`-signal-cli-config=${home}`, `-attachment-tmp-dir=${home}/`, `-avatar-tmp-dir=${home}/`], { MODE: 'json-rpc', PORT: '9602', GIN_MODE: 'release', BUILD_VERSION: 'proof' })
await until('the service', () => fetch('http://127.0.0.1:9602/v1/about').then(r => r.ok, () => false))
const answer = await fetch('http://127.0.0.1:9602/v2/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ number: BOT, recipients: [ALICE], message: 'shape' }) })
console.log(`the service answers ${answer.status} ${await answer.text()}`)
const empty = await fetch('http://127.0.0.1:9602/v2/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ number: BOT, recipients: [ALICE], remote_delete_timestamp: 1 }) })
console.log(`a delete through /v2/send: ${empty.status}, and signal-cli is asked to ${requests.at(-1).method} ${JSON.stringify(requests.at(-1).params.message)}`)

await listen(http.createServer((req, res) => {
  const parts = new URL(req.url, 'http://x').pathname.split('/').filter(Boolean), named = parts.length > (parts[0] === 'api' ? 5 : 6) - 1
  res.setHeader('content-type', 'application/json')
  if (req.url.includes('watch=')) return void res.writeHead(200).flushHeaders()
  if (named && req.method === 'GET') return void res.writeHead(404).end('{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}')
  res.end(JSON.stringify({ kind: 'List', apiVersion: 'v1', metadata: { resourceVersion: '1' }, items: [] }))
}), 9603)
fs.mkdirSync(file('.kube')); fs.writeFileSync(file('.kube/config'), `apiVersion: v1
kind: Config
clusters: [{name: none, cluster: {server: "http://127.0.0.1:9603"}}]
users: [{name: none, user: {token: unused}}]
contexts: [{name: none, context: {cluster: none, user: none}}]
current-context: none
`)

// ------------------------------------------------------------------ the hub
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=proof', '-keyout', file('key.pem'), '-out', file('cert.pem')], { stdio: 'ignore' })
const api = 'http://127.0.0.1:9604', callback = 'callback-token-of-the-session'
const hub = run('hub', 'dotnet', [dll], { ASPNETCORE_ENVIRONMENT: 'Production', ASPNETCORE_URLS: api, KUBECONFIG: file('.kube/config'), Auth__ApiKey: 'made-up-key-of-this-proof-0123456789', Auth__ApiKeyOwner: 'alice',
  ConnectionStrings__Postgres: PROOF_DB, AgentHub__CallbackBaseUrl: api, Browser__Enabled: 'false', FrontendOrigin: 'https://hub.example.com', AgentHub__ClaudeAgentImage: 'registry.example.com/a:proof', AgentHub__AgentImage: 'registry.example.com/a:proof',
  DataProtection__CertificatePem: fs.readFileSync(file('cert.pem'), 'utf8'), DataProtection__PrivateKeyPem: fs.readFileSync(file('key.pem'), 'utf8'),
  Chat__Signal__Enabled: 'true', Chat__Signal__ApiUrl: 'http://127.0.0.1:9602', Chat__Signal__Number: BOT, HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' })
await until('the hub', () => { if (hub.exitCode !== null) throw new Error('the hub ended, see ' + home); return fetch(api + '/healthz').then(r => r.ok, () => false) }, 90000)
await until('the hub listens for messages', () => fs.readFileSync(file('hub.log'), 'utf8').includes('Signal receive WebSocket connected'))
sql(`INSERT INTO app_users (owner, signal_number, signal_verified) VALUES ('alice','${ALICE}',true) ON CONFLICT (owner) DO UPDATE SET signal_number=EXCLUDED.signal_number, signal_verified=true;
INSERT INTO sessions (id, owner, title, mode, claude_session_id, agent_session_id, callback_token) VALUES ('aaaa1111','alice','Fix the shop','Interactive','c1','c1','${callback}')`)
const agent = async (method, route, body) => { const res = await fetch(`${api}/internal/sessions/aaaa1111/${route}`, { method, headers: { 'x-agent-token': callback, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); return res.json().catch(() => null) }
const quiet = async () => { for (let n = -1; n !== requests.length;) { n = requests.length; await wait(1500) } }
const kinds = list => list.map(t => t.includes('Quote a message of this session') ? 'header' : t.trim().split('\n').pop())

let mark = requests.length
await agent('POST', 'notify', { event: 'question', message: 'Which colour?' }); await quiet()
await agent('POST', 'notify', { event: 'question', message: 'Which size?' }); await quiet()
same('two questions of the agent', kinds(sent(mark)), ['header', 'Which colour?', 'Which size?'])

for (const [emoji, decision] of [['👍', 'allow'], ['👎', 'deny']]) {
  mark = requests.length
  const { id } = await agent('POST', 'permission', { tool: 'Bash', input: 'ls' }); await quiet()
  receive({ reaction: { emoji, targetAuthor: BOT, targetAuthorNumber: BOT, targetSentTimestamp: requests.at(-1).timestamp, isRemove: false } }); await quiet()
  same(`${emoji} on a permission prompt`, (await agent('GET', `permission/${id}`))?.decision, decision)
}
mark = requests.length
const { id } = await agent('POST', 'permission', { tool: 'Bash', input: 'pwd' }); await quiet()
receive({ message: 'always', quote: { id: requests.at(-1).timestamp, author: BOT, authorNumber: BOT, text: '' } }); await quiet()
same('"always" as a quote', (await agent('GET', `permission/${id}`))?.decision, 'allowAlways')

// No pod is running here. What counts is that the quote is recognised as this session's.
mark = requests.length; const question = requests.find(r => r.params.message?.includes('Which size?'))
receive({ message: 'Large', quote: { id: question?.timestamp ?? 1, author: BOT, authorNumber: BOT, text: '' } }); await quiet()
same('a quote finds its session', sent(mark), ['⚠️ Session is not running — cannot deliver the reply.'])

// The "working…" message of an answered question is removed with the next event.
sql(`UPDATE chat_session_bindings SET status_ref='1752900000001' WHERE session_id='aaaa1111'`); mark = requests.length
await agent('POST', 'notify', { event: 'question', message: 'Anything else?' }); await quiet()
same('no message without text', requests.slice(mark).map(r => [r.method, Boolean(r.params.message)]).filter(([m, text]) => m === 'send' && !text), [])
// 0.94 answers 404 here. From 0.95 signal-cli is asked to delete.
same('the service was asked to delete it', fs.readFileSync(file('service.log'), 'utf8').split('\n').filter(l => l.includes('DELETE') && l.includes(`/v1/remote-delete/${BOT}`)).length, 1)
console.log('signal-cli was asked to', requests.slice(mark).map(r => r.method).join(', '))
const hubLog = fs.readFileSync(file('hub.log'), 'utf8')
same('no phone number in the log of the hub', [BOT, ALICE].filter(n => hubLog.includes(n.slice(1))), [])
console.log(failed ? `${failed} failed, logs in ${home}` : 'ALL PASS'); process.exit(failed ? 1 : 0)
