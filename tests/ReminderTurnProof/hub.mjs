// What reaches Telegram, Slack and a Collaborator's private chat (#1090): real CLI -> real hooks ->
// real backend (DecisionRequestProof/RelayHost) -> stand-ins of the chat services. Every scenario
// names the messages each of the three chats must get, in order; one more or one less fails.
//
//   FORWARD=http://127.0.0.1:8613 CODEX_BIN=<codex> node hub.mjs [claude|codex] [scenario ...]
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const hub = process.env.FORWARD
const R = 'THE REAL ANSWER', N = 'Nothing new for the library.', P = 'ANSWER TO THE PERSON', A = 'ANSWER TO THE AGENT', Q = 'Shall I save it as a skill?'
const expected = {
  claude: { plain: [[R]], person: [[P]], personmid: [[R, P]], question: [[R, Q]], error: [[R, 'MODEL FAILED']], fleet: [[R, A]], fleetlate: [[R, A]], priority: [[R, A]], skill: [[R]], unattended: [[R]] },
  codex: { plain: [[R]], person: [[R], [P]], personmid: [[R], [P]], question: [[R], [Q]], error: [[R]], fleet: [[R], [A]], fleetlate: [[R], [A]], unattended: [[R]] }
}
const [only, ...names] = process.argv.slice(2)
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const sent = async () => (await (await fetch(hub + '/__relay/calls')).json())
  .filter(call => ['sendMessage', 'chat.postMessage'].includes(call.method)).map(call => ({ platform: call.platform, ...JSON.parse(call.body) }))
  .map(call => ({ chat: call.platform === 'slack' ? 'slack' : String(call.chat_id) === '7' ? 'collaborator' : 'telegram', text: call.text }))
let failed = 0
for (const cli of only ? [only] : ['claude', 'codex']) for (const scenario of names.length ? names : Object.keys(expected[cli])) {
  const before = (await sent()).length
  const run = spawnSync(process.execPath, [path.join(import.meta.dirname, cli + '.mjs'), scenario], { encoding: 'utf8', timeout: 90000, env: process.env })
  // The "done" notice of a run waits three seconds for a reply from chat; copies are queued.
  await wait(scenario === 'unattended' ? 5500 : 1500)
  const messages = (await sent()).slice(before)
  const wrong = ['telegram', 'slack', 'collaborator'].filter(chat => {
    const texts = messages.filter(message => message.chat === chat).map(message => message.text)
    return texts.length !== expected[cli][scenario].length || texts.some((text, index) => text.includes(N) || [R, P, A, Q, 'MODEL FAILED'].some(part =>
      (text.split(part).length - 1) !== (expected[cli][scenario][index].includes(part) ? 1 : 0)))
  })
  if (wrong.length) failed++
  console.log(wrong.length ? 'WRONG' : 'ok   ', cli, scenario, wrong.join(', '))
  for (const message of wrong.length || process.env.SHOW ? messages : []) console.log('     ', message.chat.padEnd(12), JSON.stringify(message.text))
  if (wrong.length && !messages.length) console.log(run.stdout.split('\n').slice(-25).join('\n'), run.stderr)
}
console.log(failed ? `${failed} wrong` : 'PASS')
process.exit(failed ? 1 : 0)
