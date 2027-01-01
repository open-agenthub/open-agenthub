// What reaches Telegram, Slack and a Collaborator's private chat (#1090): real CLI -> real hooks ->
// real backend (DecisionRequestProof/RelayHost) -> stand-ins of the chat services. Every scenario
// names the messages each of the three chats must get, in order; one more or one less fails.
//
//   FORWARD=http://127.0.0.1:8613 CODEX_BIN=<codex> node hub.mjs [claude|codex] [scenario ...]
//
// FROM_CHAT=1: the prompt comes from the owner's Telegram chat (#1105). That chat gets short notices,
// the Slack thread nothing. REMINDER_MS is how long the reminder's turn takes: the "done" notice waits
// three seconds, and what follows within them joins it.
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'

const hub = process.env.FORWARD
const R = 'THE REAL ANSWER', N = 'Nothing new for the library.', P = 'ANSWER TO THE PERSON', A = 'ANSWER TO THE AGENT', Q = 'Shall I save it as a skill?'
const expected = {
  claude: { plain: [[R]], person: [[P]], personmid: [[R, P]], question: [[R, Q]], error: [[R, 'MODEL FAILED']], fleet: [[R, A]], fleetlate: [[R, A]], priority: [[R, A]], skill: [[R]], failed: [['MODEL FAILED']], unattended: [[R]] },
  codex: { plain: [[R]], person: [[R], [P]], personmid: [[R], [P]], question: [[R], [Q]], error: [[R]], fleet: [[R], [A]], fleetlate: [[R], [A]], unattended: [[R]] }
}
const slow = Number(process.env.REMINDER_MS || 0) > 4000
const two = (first, second) => slow ? [[first], [second]] : [[first, second]]
const fromChat = {
  claude: { plain: [[R]], question: [[R], [Q]], error: [[R], ['MODEL FAILED']], failed: [['MODEL FAILED']], fleet: [[R], [A]] },
  // The agent's message needs no reminder's turn, so REMINDER_MS does not hold it back.
  codex: { plain: [[R]], question: two(R, Q), fleet: [[R, A]] }
}
const copies = expected
const chat = process.env.FROM_CHAT === '1'
const list = (cli, scenario, to) => !chat || to === 'collaborator' ? copies[cli][scenario] : to === 'telegram' ? fromChat[cli][scenario] : []
let terminal, typed = 0
if (chat) {
  const { WebSocketServer } = createRequire(path.resolve(import.meta.dirname, '../../agent-runtime/session-agent/package.json'))('ws')
  terminal = new WebSocketServer({ host: '127.0.0.1', port: 18656 })
  terminal.on('connection', socket => socket.on('message', raw => {
    // As the session agent answers: an idle prompt, and every guarded input accepted.
    const event = fields => socket.send(JSON.stringify({ type: 'agenthub', ...fields }))
    const message = JSON.parse(raw)
    if (message.type === 'subscribe') return event({ subtype: 'activity', state: 'idle', ready: true, guard: 0, launch: 'proof' })
    if (message.type === 'input') { event({ subtype: 'input', accepted: true }); if (message.data === '\r') typed++ }
  }))
}
const [only, ...names] = process.argv.slice(2)
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const sent = async () => (await (await fetch(hub + '/__relay/calls')).json())
  .filter(call => ['sendMessage', 'chat.postMessage'].includes(call.method)).map(call => ({ platform: call.platform, ...JSON.parse(call.body) }))
  .map(call => ({ chat: call.platform === 'slack' ? 'slack' : String(call.chat_id) === '7' ? 'collaborator' : 'telegram', text: call.text }))
let failed = 0
for (const cli of only ? [only] : ['claude', 'codex']) for (const scenario of names.length ? names : Object.keys((chat ? fromChat : expected)[cli])) {
  const before = (await sent()).length
  if (chat) {
    typed = 0
    await fetch(hub + '/__tg/update', { method: 'POST', body: JSON.stringify({ message: { chat: { id: 5 }, message_id: 100, message_thread_id: cli === 'claude' ? 11 : 22, text: 'please do the work' } }) })
    for (let i = 0; i < 100 && !typed; i++) await wait(100)
  }
  // Not spawnSync: the terminal the chat writes to lives in this process.
  const run = await new Promise(resolve => execFile(process.execPath, [path.join(import.meta.dirname, cli + '.mjs'), scenario],
    { timeout: 90000, env: process.env, maxBuffer: 1 << 26 }, (error, stdout, stderr) => resolve({ stdout, stderr })))
  // The "done" notice of a run waits three seconds for a reply from chat; copies are queued.
  await wait(chat || scenario === 'unattended' ? 5500 : 1500)
  const messages = (await sent()).slice(before)
  const wrong = ['telegram', 'slack', 'collaborator'].filter(to => {
    const want = list(cli, scenario, to)
    const texts = messages.filter(message => message.chat === to && !message.text.includes('is working')).map(message => message.text)
    return texts.length !== want.length || texts.some((text, index) => text.includes(N) || [R, P, A, Q, 'MODEL FAILED'].some(part =>
      (text.split(part).length - 1) !== (want[index].includes(part) ? 1 : 0)))
  })
  if (wrong.length) failed++
  console.log(wrong.length ? 'WRONG' : 'ok   ', cli, scenario, wrong.join(', '))
  for (const message of wrong.length || process.env.SHOW ? messages : []) console.log('     ', message.chat.padEnd(12), JSON.stringify(message.text))
  if (wrong.length && !messages.length) console.log(run.stdout.split('\n').slice(-25).join('\n'), run.stderr)
}
console.log(failed ? `${failed} wrong` : 'PASS')
process.exit(failed ? 1 : 0)
