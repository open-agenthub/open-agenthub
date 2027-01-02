// See README.md. Real hub, real PostgreSQL, real signal-cli-rest-api. Only signal-cli behind it is a stand-in, because
// sending needs a registered phone number.
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const [dll, service, licenceKey] = process.argv.slice(2)
const { PROOF_DB, PSQL } = process.env
if (!service || !PROOF_DB || !PSQL) { console.error('usage: PROOF_DB=… PSQL="psql …" node proof.mjs <hub dll> <signal-cli-rest-api> [<licence-key.pem>]'); process.exit(2) }
const BOT = '+15550000000', ALICE = '+15550000001'
const wait = ms => new Promise(ok => setTimeout(ok, ms))
const listen = (server, port) => new Promise(ok => server.listen(port, '127.0.0.1', ok))
const [psql, ...options] = PSQL.split(' ')
const sql = text => execFileSync(psql, [...options, '-qAt', '-v', 'ON_ERROR_STOP=1'], { input: text, encoding: 'utf8' }).trim()
let failed = 0
const same = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${JSON.stringify(got)}${ok ? '' : ' instead of ' + JSON.stringify(want)}`) }
async function until(what, test, ms = 15000) { for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (await test()) return; throw new Error('not seen: ' + what) }
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-proof-')), file = name => path.join(home, name)

// ------------------------------------------------------------------ signal-cli's JSON-RPC socket
const outcomes = []
const requests = []; let socket = null, clock = 1752900000000
await listen(net.createServer(s => {
  socket = s; let rest = ''; s.on('error', () => { })
  s.on('data', data => {
    rest += data; const lines = rest.split('\n'); rest = lines.pop()
    for (const { id, method, params } of lines.map(l => JSON.parse(l))) {
      const timestamp = ++clock; requests.push({ method, params, timestamp })
      s.write(JSON.stringify({ jsonrpc: '2.0', id, result: { timestamp, results: [{ recipientAddress: { number: ALICE }, type: outcomes.shift() ?? 'SUCCESS' }] } }) + '\n')
    }
  })
}), 9601)
const receive = (dataMessage, from = ALICE) => { const timestamp = ++clock; socket.write(JSON.stringify({ jsonrpc: '2.0', method: 'receive', params: { account: BOT,
  envelope: { source: from, sourceNumber: from, sourceUuid: crypto.randomUUID(), sourceName: 'Alice', sourceDevice: 1, timestamp, dataMessage: { timestamp, message: null, ...dataMessage } } } }) + '\n') }
const sent = from => requests.slice(from).map(r => r.params.message)

// ------------------------------------------------------------------ the real service and a cluster with nothing in it
fs.writeFileSync(file('jsonrpc2.yml'), 'config:\n  <multi-account>:\n    tcp_port: 9601\n    fifo_pathname: unused\n')
const log = name => fs.openSync(file(name), 'a'), children = []
process.once('exit', () => children.forEach(c => c.kill('SIGKILL')))
const run = (name, command, args, env) => { const out = log(name + '.log'); const c = spawn(command, args, { stdio: ['ignore', out, out], env: { ...process.env, HOME: home, ...env } }); children.push(c); return c }
run('service', service, [`-signal-cli-config=${home}`, `-attachment-tmp-dir=${home}/`, `-avatar-tmp-dir=${home}/`], { MODE: 'json-rpc', PORT: '9602', GIN_MODE: 'release', BUILD_VERSION: 'proof' })
await until('the service', () => fetch('http://127.0.0.1:9602/v1/about').then(r => r.ok, () => false))
const answer = await fetch('http://127.0.0.1:9602/v2/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ number: BOT, recipients: [ALICE], message: 'shape' }) })
same('the service answers with a string', [answer.status, typeof [await answer.json()].flat()[0].timestamp], [201, 'string'])
for (const reason of ['UNREGISTERED_FAILURE', 'NETWORK_FAILURE', 'IDENTITY_FAILURE', 'RATE_LIMIT_FAILURE', 'INVALID_PRE_KEY_FAILURE']) {
  outcomes.push(reason)
  const response = await fetch('http://127.0.0.1:9602/v2/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ number: BOT, recipients: [ALICE], message: 'shape' }) })
  const [entry] = await response.json()
  same('a timestamp even on failure', [response.status, typeof entry.timestamp, entry.errors.recipients[0].reason, entry.errors.recipients[0].number === ALICE], [201, 'string', reason, true])
}
const empty = await fetch('http://127.0.0.1:9602/v2/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ number: BOT, recipients: [ALICE], remote_delete_timestamp: 1 }) })
same('a delete through /v2/send would send a message without text', [empty.status, requests.at(-1).method, requests.at(-1).params.message], [201, 'send', ''])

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
const api = 'http://127.0.0.1:9604', callback = 'callback-token-of-the-session', key = 'made-up-key-of-this-proof-0123456789'
const hub = run('hub', 'dotnet', [dll], { ASPNETCORE_ENVIRONMENT: 'Production', ASPNETCORE_URLS: api, KUBECONFIG: file('.kube/config'), Auth__ApiKey: key, Auth__ApiKeyOwner: 'alice', Ee__Admins: 'alice',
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
  const { id } = await agent('POST', 'permission', { tool: 'Bash', input: 'ls' }); await quiet()
  receive({ reaction: { emoji, targetAuthor: BOT, targetAuthorNumber: BOT, targetSentTimestamp: requests.at(-1).timestamp, isRemove: false } }); await quiet()
  same(`${emoji} on a permission prompt`, (await agent('GET', `permission/${id}`))?.decision, decision)
}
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

// ------------------------------------------------------------------ copies for Collaborators (Enterprise)
const BOB = '+15550000002', CAROL = '+15550000003', VERA = '+15550000004', GINA = '+15550000005', PETE = '+15550000006', PAULA = '+15550000007'
if (licenceKey) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const text = `${encode({ alg: 'ES256', typ: 'JWT' })}.${encode({ lid: crypto.randomUUID(), org: 'Example', email: 'billing@example.com', seats: 50, plan: 'subscription', validUntil: new Date(Date.now() + 864e5).toISOString() })}`
  const token = `${text}.${crypto.sign('SHA256', Buffer.from(text), { key: fs.readFileSync(licenceKey, 'utf8'), dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
  const call = (method, route, body) => fetch(api + route, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then(r => r.status)
  same('licence', await call('POST', '/api/admin/license', { token }), 200)
  sql([['bob', BOB, 'Collaborator'], ['carol', CAROL, 'Collaborator'], ['vera', VERA, 'Viewer']].map(([name, number, role]) =>
    `INSERT INTO app_users (owner, signal_number, signal_verified) VALUES ('${name}','${number}',true); INSERT INTO session_shares (session_id, recipient_owner, role) VALUES ('aaaa1111','${name}','${role}');`).join('\n'))
  const to = (from, number) => requests.slice(from).filter(r => JSON.stringify(r.params).includes(number)).map(r => ({ text: r.params.message, id: r.timestamp }))
  const quote = (number, message, id) => receive({ message, quote: { id, author: BOT, authorNumber: BOT, text: '' } }, number)
  const decide = async (question, more) => { mark = requests.length; const { id } = await agent('POST', 'decisions', { question, options: ['Red', 'Blue'], allowText: true, ...more }); await quiet(); return id }
  const state = id => sql(`SELECT status || ' ' || COALESCE(answer, '') || ' ' || COALESCE(answered_by, '') || ' ' || COALESCE(answered_via, '') FROM decision_requests WHERE id='${id}'`).trim()

  let asked = await decide(`Paint with ${callback}?`)
  same('who gets a copy', [BOB, CAROL, VERA].map(n => to(mark, n).length), [1, 1, 0])
  const [bob] = to(mark, BOB), [carol] = to(mark, CAROL)
  same('the copy explains itself and hides the secret', [bob.text.includes('alice shared this session with you. Quote a message with !off'), bob.text.includes('1. Red\n2. Blue'), bob.text.includes(callback)], [true, true, false])
  mark = requests.length
  receive({ reaction: { emoji: '👍', targetAuthor: BOT, targetAuthorNumber: BOT, targetSentTimestamp: bob.id, isRemove: false } }, BOB); await quiet()
  quote(VERA, '1', bob.id); await quiet()
  same('a reaction and somebody else decide nothing', [state(asked), to(mark, BOB).length], ['pending', 0])
  // Not in the same moment: the service itself drops a message while it hands over the one before (docs/chat-relay.md).
  quote(CAROL, 'Green', carol.id); await wait(50); quote(BOB, '2', bob.id); await quiet()
  const winner = state(asked).includes(' carol ') ? CAROL : BOB, other = winner === BOB ? CAROL : BOB
  same('the first answer counts', ['answered Green carol signal', 'answered Blue bob signal'].includes(state(asked)), true)
  same('the winner hears it once', to(mark, winner).map(m => m.text), ['Answer accepted.'])
  same('the other hears who answered', to(mark, other).every(m => /(answered by|by) (bob|carol)/.test(m.text)) && to(mark, other).length, 2)

  mark = requests.length
  // Not Bash: alice allowed that for the whole run above.
  const waiting = await agent('POST', 'permission', { tool: 'Write', input: 'build.txt' }); await quiet()
  const notice = to(mark, BOB)[0]
  same('a command: the notice for a Collaborator', notice.text.endsWith('An approval is waiting for alice.'), true)
  for (const id of [notice.id, to(mark, ALICE)[0].id]) for (const emoji of ['👍', '👎']) receive({ reaction: { emoji, targetAuthor: BOT, targetAuthorNumber: BOT, targetSentTimestamp: id, isRemove: false } }, BOB)
  quote(BOB, 'always', notice.id); await quiet()
  same('a Collaborator cannot decide it', (await agent('GET', `permission/${waiting.id}`)).decision, 'pending')
  receive({ reaction: { emoji: '👍', targetAuthor: BOT, targetAuthorNumber: BOT, targetSentTimestamp: to(mark, ALICE)[0].id, isRemove: false } }); await quiet()
  same('the owner can', (await agent('GET', `permission/${waiting.id}`)).decision, 'allow')

  asked = await decide('Closed by alice?'); mark = requests.length
  same('alice answers in the web app', await call('POST', `/api/decisions/${asked}/answer`, { option: 0 }), 200); await quiet()
  const line = to(mark, BOB)[0]; mark = requests.length; quote(BOB, '!off', line.id); await quiet()
  same('the closing line can be quoted with "!off" too', to(mark, BOB).map(m => m.text), ['Messages turned off.'])
  sql("UPDATE session_shares SET send_messages=true WHERE recipient_owner='bob'; DELETE FROM session_message_choices WHERE recipient_owner='bob'")

  asked = await decide('On or off?'); const last = to(mark, BOB)[0]
  quote(BOB, 'off', last.id); await quiet(); same('"off" is an answer', state(asked), 'answered off bob signal')
  mark = requests.length; quote(BOB, '!off', last.id); await quiet(); same('"!off" is the switch', to(mark, BOB).map(m => m.text), ['Messages turned off.'])
  asked = await decide('And now?'); same('quiet for one, not for the other', [to(mark, BOB).length, to(mark, CAROL).length], [0, 1])
  const open = to(mark, CAROL)[0]; same('share removed', await call('DELETE', '/api/ee/sessions/aaaa1111/shares/users/carol'), 204)
  mark = requests.length
  const left = await agent('POST', 'permission', { tool: 'Write', input: 'dist.txt' }); await quiet()
  same('no notice after the share ended', [to(mark, CAROL).length, to(mark, ALICE).length], [0, 1])
  for (const id of [open.id, to(mark, ALICE)[0].id]) for (const emoji of ['👍', '👎']) receive({ reaction: { emoji, targetAuthor: BOT, targetAuthorNumber: BOT, targetSentTimestamp: id, isRemove: false } }, CAROL)
  await quiet()
  same('a reaction after the share ended decides nothing', [(await agent('GET', `permission/${left.id}`)).decision, state(asked)], ['pending', 'pending'])
  mark = requests.length; quote(CAROL, '1', open.id); await quiet(); same('her copy is closed', [state(asked), to(mark, CAROL).map(m => m.text)], ['pending', ['This message is no longer valid.']])

  // People who come in through a group, the project or the parent session, and switched it on (docs/session-sharing.md).
  sql([['gina', GINA], ['pete', PETE], ['paula', PAULA]].map(([name, number]) => `INSERT INTO app_users (owner, signal_number, signal_verified) VALUES ('${name}','${number}',true);`).join('\n') + `
    INSERT INTO projects (id, owner, name) VALUES ('shop','alice','Shop'); INSERT INTO sessions (id, owner, title, mode, claude_session_id, agent_session_id, callback_token) VALUES ('parent01','alice','Plan','Interactive','c2','c2','another-token');
    UPDATE sessions SET project_id='shop', parent_session_id='parent01' WHERE id='aaaa1111'; UPDATE decision_requests SET status='cancelled' WHERE status='pending';
    INSERT INTO user_groups (owner, group_name) VALUES ('gina','ops'); INSERT INTO session_group_shares (session_id, group_name, role) VALUES ('aaaa1111','ops','Collaborator');
    INSERT INTO project_shares (project_id, subject_type, subject, role) VALUES ('shop','user','pete','Collaborator'); INSERT INTO session_shares (session_id, recipient_owner, role) VALUES ('parent01','paula','Collaborator');`)
  const three = [GINA, PETE, PAULA], each = () => three.map(n => to(mark, n).length)
  await decide('Before they choose?'); same('access alone sends nothing', each(), [0, 0, 0])
  sql(`INSERT INTO session_message_choices (session_id, recipient_owner, enabled) VALUES ('aaaa1111','gina',true), ('aaaa1111','paula',true); INSERT INTO project_message_choices (project_id, recipient_owner, enabled) VALUES ('shop','pete',true)`)
  asked = await decide('Which door?'); same('a question to each way in', each(), [1, 1, 1])
  const [gina, pete, paula] = three.map(n => to(mark, n)[0])
  same('why, and how to stop it', [gina, pete, paula].map(m => [m.text.includes('You switched on messages for this session of alice.'), m.text.includes('You switched on questions and failures from all sessions in Shop.'), m.text.includes('!off')]), [[true, false, true], [false, true, true], [true, false, true]])
  quote(PETE, '2', pete.id); await quiet(); same('an answer counts', state(asked), 'answered Blue pete signal')
  mark = requests.length; await agent('POST', 'notify', { event: 'question', idle: true, message: 'The result.' }); await quiet(); same('a result: not from the project', each(), [1, 0, 1])
  mark = requests.length; await agent('POST', 'notify', { event: 'failed', message: 'It failed.' }); await quiet(); same('a failure: everybody', each(), [1, 1, 1])
  asked = await decide('Who is still here?'); const old = to(mark, GINA)[0], last2 = to(mark, PETE)[0]
  sql("DELETE FROM user_groups WHERE owner='gina'"); mark = requests.length; quote(GINA, '1', old.id); await quiet()
  same('out of the group: the copy is closed and the choice gone', [state(asked), to(mark, GINA).map(m => m.text), sql("SELECT count(*) FROM session_message_choices WHERE recipient_owner='gina'")], ['pending', ['This message is no longer valid.'], '0'])
  mark = requests.length; quote(PETE, '!off', last2.id); await quiet(); same('"!off" in a project: this session only', [to(mark, PETE).map(m => m.text), sql("SELECT enabled FROM project_message_choices WHERE recipient_owner='pete'")], [['Messages turned off.'], 't'])
  await decide('Quiet now?'); same('and quiet', each(), [0, 0, 1])
}
const notice = async () => {
  const response = await fetch(api + '/api/sessions/aaaa1111', { headers: { authorization: `Bearer ${key}` } })
  if (!response.ok) throw new Error('Session query returned ' + response.status)
  return (await response.json()).signalNotice ?? null
}
outcomes.push('UNREGISTERED_FAILURE')
mark = requests.length
await agent('POST', 'notify', { event: 'question', message: 'A new question?' }); await quiet()
same('one attempt and an owner notice', [requests.length - mark, await notice()], [1, 'failed-question'])
same('no receipt for the failed send', sql(`SELECT count(*) FROM chat_messages WHERE message_ref='${requests[mark].timestamp}'`), '0')
outcomes.push('NETWORK_FAILURE', 'SUCCESS')
mark = requests.length
await agent('POST', 'notify', { event: 'question', message: 'Which day?' }); await quiet()
same('one retry succeeds and clears the notice', [requests.length - mark, await notice()], [2, null])
outcomes.push('SUCCESS', 'UNREGISTERED_FAILURE', 'SUCCESS')
mark = requests.length
await agent('POST', 'notify', { event: 'question', message: 'A line of text.\n'.repeat(600) + 'Which one?' }); await quiet()
same('the fallback keeps the warning for the missing part', [requests.length - mark, requests.at(-1).params.message.includes('may be missing'), await notice()], [3, true, 'failed-question'])
const hubLog = fs.readFileSync(file('hub.log'), 'utf8')
same('no phone number in the log of the hub', [BOT, ALICE, BOB, CAROL, VERA, GINA, PETE, PAULA].filter(n => hubLog.includes(n.slice(1))), [])
console.log(failed ? `${failed} failed, logs in ${home}` : 'ALL PASS'); process.exit(failed ? 1 : 0)
