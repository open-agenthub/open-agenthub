// See README.md. Copies for people with a direct share.
import { agent, at, call, callback, calls, copies, dll, edited, finish, licence, notices, olderDll, people, posted, press, quiet, same, say, share, sql, start, state, until, wait } from './rig.mjs'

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
await agent(old, 'decisions', { question: 'Which colour?', options: ['Red', 'Blue'], allowText: true })
await quiet(); same('asked at the released hub', posted(mark).map(c => [c.chat, c.to]), [['telegram', '22']])
mark = calls.length
const second = (await agent(a, 'decisions', { question: `Deploy with ${callback}?`, options: ['Now', 'Later'], allowText: true })).json.id
await quiet()
const sent = posted(mark)
same('asked at the new hub', sent.map(c => [c.chat, c.to]).sort(), [['slack', 'DUBOB'], ['slack', 'DUCAROL'], ['telegram', '22']])
same('the secret is masked', [sent.some(c => JSON.stringify(c.body).includes(callback)), sent.every(c => c.text.includes('Deploy with '))], [false, true])
same('bob is told why', sent.find(c => c.to === 'DUBOB').text.includes('alice shared this session with you'), true)
const bob = sent.find(c => c.to === 'DUBOB')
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
mark = calls.length; state.slow = 'DUBOB'
const hook = await agent(a, 'notify', { event: 'finished', message: Array.from({ length: 700 }, (_, i) => `line ${i} <b>`).join('\n') })
same('the hook is answered at once', [hook.status, hook.ms < 1000], [204, true])
await until('carol has hers', () => posted(mark).some(c => c.to === 'DUCAROL')); same('before bob', posted(mark).some(c => c.to === 'DUBOB'), false)
state.slow = null; await quiet()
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
await a.stop(); await b.stop()
finish()
