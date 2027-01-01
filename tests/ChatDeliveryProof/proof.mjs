// See README.md. Takes about a minute.
import { spawn } from 'node:child_process'
import http from 'node:http'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const size = 12_000
const answer = letter => Array.from({ length: size / 10 }, (_, i) => letter + String(i).padStart(8, '0') + '\n').join('').slice(0, size - 1)
let failed = 0
const check = (ok, what) => { if (!ok) failed++; console.log(ok ? 'ok   ' : 'WRONG', what) }

async function host(number, delay, run) {
  const port = 8620 + number
  const url = 'http://127.0.0.1:' + port
  // The chats run here: they have to outlive the hub.
  const sent = []
  const chats = http.createServer(async (request, response) => {
    const parts = []; for await (const part of request) parts.push(part)
    const method = request.url.split('?')[0].split('/').at(-1)
    response.setHeader('content-type', 'application/json')
    if (method === 'getUpdates') await wait(1000)
    if (['sendMessage', 'chat.postMessage'].includes(method)) {
      await wait(delay)
      sent.push({ chat: method === 'sendMessage' ? 'telegram' : 'slack', text: JSON.parse(Buffer.concat(parts)).text })
    }
    response.end(JSON.stringify({ ok: method !== 'apps.connections.open', ts: '1700000099.' + sent.length, result: method === 'getUpdates' ? [] : { message_id: sent.length + 1 } }))
  })
  await new Promise(resolve => chats.listen(port + 100, '127.0.0.1', resolve))
  const hub = spawn('dotnet', [process.argv[2]], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, COMPLETION_PROOF: '1', PROOF_URL: url,
    CHAT_URL: 'http://127.0.0.1:' + (port + 100), ConnectionStrings__Postgres: process.env.PROOF_POSTGRES + number } })
  const exited = new Promise(resolve => hub.on('exit', resolve))
  for (let i = 0; i < 100; i++) { try { await fetch(url + '/__relay/calls'); break } catch { await wait(200) } }
  const report = async (agent, message) => {
    const started = Date.now()
    const status = await fetch(`${url}/internal/sessions/s-${agent}/notify`, { method: 'POST', signal: AbortSignal.timeout(3000),
      headers: { 'content-type': 'application/json', 'x-agent-token': 'proof-token-' + agent },
      body: JSON.stringify({ event: 'question', idle: true, message }) }).then(response => response.status, error => error.name)
    return { status, ms: Date.now() - started }
  }
  // What the chat shows, without the headers and the quote marks around each part.
  const text = chat => sent.filter(message => message.chat === chat).map(message => message.text.split('\n').map(line => line.replace(/^&?>? ?/, ''))
    .filter(line => /^[A-Z]\d{1,8}$/.test(line)).join('\n')).join('\n')
  await run({ report, sent, text, stop: async () => { const started = Date.now(); hub.kill('SIGTERM'); await exited; return Date.now() - started } })
  if (hub.exitCode === null) { hub.kill('SIGTERM'); await exited }
  chats.closeAllConnections(); chats.close()
}
const chats = ['telegram', 'slack']
await Promise.all([
  host(1, 500, async ({ report, sent, text }) => {
    const first = await report('codex', answer('A')), second = await report('codex', answer('B'))
    check(first.status === 204 && first.ms < 1000, `the hook is answered at once (${first.status}, ${first.ms} ms; then ${second.status}, ${second.ms} ms)`)
    for (let i = 0; i < 60 && chats.some(chat => !text(chat).endsWith(answer('B').slice(-9))); i++) await wait(500)
    await wait(1500)
    for (const chat of chats) check(text(chat) === answer('A') + '\n' + answer('B'), `${chat}: two long answers, every part once and in order (${sent.filter(m => m.chat === chat).length} messages)`)
  }),
  host(2, 500, async ({ report, text, stop, sent }) => {
    await report('codex', answer('A'))
    await wait(1000)
    const ms = await stop()
    for (const chat of chats) check(text(chat) === answer('A') && !sent.some(m => m.text.includes('may be missing')), `${chat}: a shutdown after one part still sends the others (${ms} ms)`)
  }),
  // Three answers wait, each takes about fifteen seconds: twenty seconds are not enough for them.
  host(3, 2500, async ({ report, stop, sent }) => {
    for (const letter of 'ABC') await report('codex', answer(letter))
    await wait(6000)
    const ms = await stop()
    for (const chat of chats) {
      const texts = sent.filter(message => message.chat === chat).map(message => message.text)
      check(texts.length > 4 && ms < 30_000 && texts.at(-1).includes('A part of this answer may be missing') && texts.filter(text => text.includes('may be missing')).length === 1,
        `${chat}: what a shutdown cannot finish ends with the hint (${texts.length} messages, ${ms} ms)`)
    }
  })
])
console.log(failed ? failed + ' wrong' : 'PASS')
process.exit(failed ? 1 : 0)
