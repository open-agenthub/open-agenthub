// See README.md. Copies for people who reach a session through a group, a project or a parent session.
import http from 'node:http'
import { agent, at, call, callback, callbackOf, calls, claims, copies, dll, edited, finish, licence, notices, olderDll, people, posted, press, quiet, refused, same, say, sql, start, state, until, wait } from './rig.mjs'

// The groups come from the provider's userinfo, which can stop answering.
// Everybody's address is confirmed here; proof.mjs covers the others.
delete claims.dave; delete claims.erin
const groups = { alice: ['ops'], bob: ['ops'] }; let down = false
await new Promise(ok => http.createServer((req, res) => {
  const sub = JSON.parse(Buffer.from(req.headers.authorization.split('.')[1], 'base64url')).sub
  res.writeHead(down ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ sub, groups: groups[sub.slice(4)] ?? [] }))
}).listen(9497, '127.0.0.1', ok))
const hubOptions = { Ee__Groups__Source: 'userinfo', Ee__Groups__UserinfoEndpoint: 'http://127.0.0.1:9497/', Ee__Groups__RefreshSeconds: '10', Ee__Groups__RetryAfterFailureSeconds: '5' }
// The hub asks the provider again after ten seconds, with the next request of the person.
const signIn = async (hub, name) => { await wait(10500); await call(hub, name, 'GET', '/api/projects') }
const to = list => list.map(c => `${c.chat} ${c.to}`).sort()
const invalid = ':information_source: This message is no longer valid.'
const decide = async (hub, question, id = 's1') => { const mark = calls.length; const asked = (await agent(hub, 'decisions', { question, options: ['One', 'Two'], allowText: true }, id)).json.id; await quiet(); return { id: asked, list: posted(mark) } }
const answer = id => sql(`SELECT status || ' ' || COALESCE(answer, '') || ' ' || COALESCE(answered_by, '') FROM decision_requests WHERE id='${id}'`).trim()
const switchSession = async (hub, name, on, id = 's1') => (await call(hub, name, 'PUT', `/api/ee/sessions/${id}/messages`, on)).status
const switchProject = async (hub, name, on) => (await call(hub, name, 'PUT', '/api/ee/projects/shop/messages', on)).status
const level = async (hub, name, id = 's1') => (await call(hub, name, 'GET', '/api/sessions/shared')).json.find(s => s.id === id)?.messages

// The version before, with people on every way: erin has a direct share, bob the group, carol the project, dave the parent
// session, vera the project as Viewer.
let old = await start(olderDll, 8495, hubOptions)
await call(old, 'admin', 'POST', '/api/admin/license', { token: licence })
await old.stop(); old = await start(olderDll, 8495, hubOptions)
for (const name of ['alice', 'bob', 'carol', 'dave', 'erin', 'vera']) { await call(old, name, 'GET', '/api/projects'); people[at(name)] = { id: 'U' + name.toUpperCase(), team_id: 'T1', profile: { email: at(name) } } }
const session = (id, owner, project, parent) => `INSERT INTO sessions (id, owner, title, mode, claude_session_id, agent_session_id, callback_token, project_id, parent_session_id) VALUES ('${id}','${owner}','Task ${id}','Interactive','c-${id}','c-${id}','${callbackOf(id)}',${project ? `'${project}'` : 'NULL'},${parent ? `'${parent}'` : 'NULL'});`
sql(`INSERT INTO projects (id, owner, name) VALUES ('shop','alice','Shop'); ${session('top', 'alice')} ${session('s1', 'alice', 'shop', 'top')} ${session('mine', 'carol')}
UPDATE app_users SET telegram_chat_id='22' WHERE owner='carol'; UPDATE app_users SET slack_enabled=false WHERE owner='carol'`)
const shares = [['sessions/s1/shares/users', { recipient: 'erin', role: 'Collaborator' }], ['sessions/top/shares/users', { recipient: 'dave', role: 'Collaborator' }], ['sessions/s1/shares/groups', { group: 'ops', role: 'Collaborator' }]]
for (const [route, body] of shares) same(`share: ${route}`, (await call(old, 'alice', route.endsWith('groups') ? 'PUT' : 'POST', `/api/ee/${route}`, body)).status < 300, true)
for (const [subject, role] of [['carol', 'Collaborator'], ['vera', 'Viewer']]) same(`project for ${subject}`, (await call(old, 'alice', 'PUT', '/api/ee/projects/shop/shares', { subjectType: 'user', subject, role })).status < 300, true)

// 1. The new hub starts beside it. Nobody gets anything new until they choose.
let mark = calls.length
const a = await start(dll, 8493, hubOptions); await quiet()
same('the update itself sends nothing', copies(mark).length, 0)
for (const [name, hub] of [['version before', old], ['new', a]]) same(`asked at the ${name}: the direct share only, once`, to((await decide(hub, `Asked at the ${name}?`)).list), ['slack DUERIN'])
for (const name of ['bob', 'carol', 'dave', 'erin', 'vera']) same(`${name} sees`, (await level(a, name)) ?? null, { erin: 'all', vera: null }[name] === undefined ? 'none' : { erin: 'all', vera: null }[name])

// 2. The switches, by the page's own requests.
same('project offered', (await Promise.all(['alice', 'bob', 'carol', 'dave', 'vera'].map(async n => (await call(a, n, 'GET', '/api/sessions/shared/projects')).json.map(p => p.name).join()))), ['', '', 'Shop', '', ''])
same('a Viewer and a stranger to the project cannot switch on', [await switchSession(a, 'vera', true), await switchProject(a, 'vera', true), await switchProject(a, 'bob', true), await switchProject(a, 'alice', true)], [404, 404, 404, 404])
same('bob, dave: this session. carol: the project', [await switchSession(a, 'bob', true), await switchSession(a, 'dave', true), await switchProject(a, 'carol', true)], [204, 204, 204])
same('what they see now', [await level(a, 'bob'), await level(a, 'dave'), await level(a, 'carol')], ['all', 'all', 'questions'])
let asked = await decide(a, `Deploy with ${callback}?`)
same('a question reaches each way once', to(asked.list), ['slack DUBOB', 'slack DUDAVE', 'slack DUERIN', 'telegram 22'])
const text = who => asked.list.find(c => c.to === who).text
same('each is told why', [text('DUBOB').includes('You switched on messages for this session of alice.'), text('22').includes('You switched on questions and failures from all sessions in Shop.'), text('22').includes('https://hub.example.com'), text('DUERIN').includes('You switched')], [true, true, true, false])
same('the secret is masked', asked.list.some(c => JSON.stringify(c.body).includes(callback)), false)
same('asked at the version before: still the direct share only, once', to((await decide(old, 'Mixed?')).list), ['slack DUERIN'])
mark = calls.length
same('answered at the version before, pressed late here', (await call(old, 'alice', 'POST', `/api/decisions/${asked.id}/answer`, { option: 0 })).status, 200); await quiet()
await press(a.socket, asked.list.find(c => c.to === 'DUBOB'), 'UBOB', '1'); same('the late press', notices(mark), [':information_source: Already answered by alice.'])
await old.stop()

// 3. What a project sends.
mark = calls.length; await agent(a, 'notify', { event: 'question', idle: true, message: 'The result.' }); await quiet()
same('a result: not from the project', to(posted(mark)), ['slack DUBOB', 'slack DUDAVE', 'slack DUERIN'])
mark = calls.length; await agent(a, 'permission', { tool: 'Write', input: 'x' }); await quiet()
same('a waiting approval: not from the project', to(posted(mark)), ['slack DUBOB', 'slack DUDAVE', 'slack DUERIN'])
mark = calls.length; await agent(a, 'notify', { event: 'failed', message: 'It failed.' }); await quiet()
same('a failure', to(posted(mark)), ['slack DUBOB', 'slack DUDAVE', 'slack DUERIN', 'telegram 22'])
sql(session('later', 'alice', 'shop')); same('a session that joins later', to((await decide(a, 'Later?', 'later')).list), ['telegram 22'])
await switchSession(a, 'carol', true); mark = calls.length; await agent(a, 'notify', { event: 'question', idle: true, message: 'Another result.' }); await quiet()
same('everything from one session', to(posted(mark)).includes('telegram 22'), true)
await switchSession(a, 'carol', false); same('nothing from one session', to((await decide(a, 'Quiet?')).list).includes('telegram 22'), false)
same('followed again', [(await call(a, 'carol', 'DELETE', '/api/ee/sessions/s1/messages')).status, await level(a, 'carol')], [204, 'questions'])

// 4. Two hubs: three answers at the same moment.
const b = await start(dll, 8494, hubOptions)
for (let round = 1; round <= 10; round++) {
  mark = calls.length; asked = { id: (await agent(round % 2 ? a : b, 'decisions', { question: `Round ${round}?`, options: ['One', 'Two'], allowText: true })).json.id }
  await until('four copies', () => posted(mark).length === 4); await wait(300)
  const copy = who => posted(mark).find(c => c.to === who)
  const web = wait(round * 8).then(() => call(b, 'carol', 'GET', '/api/projects')).then(() => call(b, 'alice', 'POST', `/api/decisions/${asked.id}/answer`, { text: 'Web' }))
  await Promise.all([press(a.socket, copy('DUBOB'), 'UBOB', '0'), say(b.socket, copy('DUDAVE'), 'UDAVE', 'Mine'), web])
  await until('every copy closed', () => edited(mark).length === 4, 30000)
  const [, got, by] = answer(asked.id).split(' ')
  same(`round ${round}: ${by}`, [notices(mark).filter(t => t.includes('Answer accepted')).length + ((await web).status === 200 ? 1 : 0), { bob: 'One', dave: 'Mine', alice: 'Web' }[by] === got], [1, true])
}

// 5. The end of each way, and coming back. A session has five open questions at most.
sql("UPDATE decision_requests SET status='cancelled' WHERE status='pending'")
asked = await decide(a, 'Who stays?')
groups.bob = []; await signIn(b, 'bob')
await call(a, 'alice', 'DELETE', '/api/ee/sessions/top/shares/users/dave')
for (const [name, hub] of [['bob', b], ['dave', a]]) {
  mark = calls.length; const copy = asked.list.find(c => c.to === 'DU' + name.toUpperCase())
  await press(hub.socket, copy, 'U' + name.toUpperCase(), '0'); same(`${name} without access`, [notices(mark), answer(asked.id)], [[invalid], 'pending'])
}
groups.bob = ['ops']; await signIn(b, 'bob'); await call(a, 'alice', 'POST', '/api/ee/sessions/top/shares/users', { recipient: 'dave', role: 'Collaborator' })
mark = calls.length; await press(a.socket, asked.list.find(c => c.to === 'DUBOB'), 'UBOB', '0')
same('bob is back: the old button stays dead and nothing is on', [notices(mark), answer(asked.id), await level(a, 'bob'), await level(a, 'dave')], [[invalid], 'pending', 'none', 'none'])
await switchSession(a, 'bob', true)
down = true; sql("UPDATE user_groups SET updated_at = now() - interval '2 hours' WHERE owner='bob'"); await signIn(a, 'bob')
same('the provider has not answered for too long: nothing is sent', [sql("SELECT count(*) FROM user_groups WHERE owner='bob'"), to((await decide(a, 'Outage?')).list).includes('slack DUBOB')], ['0', false])
down = false; await signIn(a, 'bob')
same('and after the outage the choice is still there', to((await decide(a, 'After the outage?')).list).includes('slack DUBOB'), true)

same('the limit of open questions was not reached', sql("SELECT count(*) < 5 FROM decision_requests WHERE session_id='s1' AND status='pending'"), 't')

// 6. Many sessions of the project fail at once. carol's own session writes to the same conversation meanwhile.
sql(Array.from({ length: 20 }, (_, i) => session(`many${i}`, 'alice', 'shop')).join(' '))
for (const [chat, conversation] of [['telegram', '22'], ['slack', 'DUCAROL']]) {
  if (chat === 'slack') sql("UPDATE app_users SET telegram_chat_id=NULL, slack_enabled=true WHERE owner='carol'; DELETE FROM chat_session_bindings WHERE session_id='mine'")
  await agent(a, 'notify', { event: 'question', message: `Warm up ${chat}?` }, 'mine'); await quiet()
  state.pause = 1000; refused.length = 0
  const own = async name => { const from = Date.now(), at = calls.length; await agent(a, 'notify', { event: 'question', message: name }, 'mine'); await until(name, () => calls.slice(at).some(c => c.to === conversation && c.text?.includes(name)), 20000); return Date.now() - from }
  const alone = await own(`Alone ${chat}?`); await wait(1500); mark = calls.length
  for (let i = 0; i < 20; i++) void agent(a, 'notify', { event: 'failed', message: `failed ${i}` }, `many${i}`)
  const got = () => posted(mark).filter(c => c.to === conversation)
  await until('the first copies', () => got().length >= 2, 20000)
  const during = []; for (let n = 1; n <= 8; n++) { during.push(await own(`During ${n} ${chat}?`)); await wait(300 + n * 90) }
  const before = got().length
  await until('all copies', () => got().length === 20, 150000)
  console.log(`     ${chat}: own message alone ${alone} ms, while copies wait ${during.join(', ')} ms; ${before} copies were sent by then; refused at first: ${refused.filter(t => t.startsWith('📨')).length} copies, ${refused.filter(t => !t.startsWith('📨')).length} own`)
  same(`${chat}: eight own messages in time, before the copies were through`, [during.every(ms => ms < 3000), before < 20, new Set(got().map(c => c.text.match(/failed \d+/)[0])).size], [true, true, 20])
  state.pause = 0; await quiet()
}
same('never in a channel', copies(0).filter(c => c.chat === 'slack' && !/^DU(BOB|DAVE|ERIN|CAROL)$/.test(c.to)).length, 0)
await a.stop(); await b.stop(); finish()
