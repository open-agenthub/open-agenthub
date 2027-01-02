// What the real Codex TUI reports to the hub around the skill reminder's turn (#1090).
// Same idea and scenario names as claude.mjs: the runtime's own hooks (requirements.toml, written
// into a fresh CODEX_HOME), a stand-in model and a stand-in hub that records every call.
//
//   CODEX_BIN=<codex> node codex.mjs plain|person|personmid|question|error|fleet|fleetlate|unattended
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const scenario = process.argv[2] || 'plain'
const root = path.resolve(import.meta.dirname, '..', '..')
const runtime = process.env.RUNTIME_SOURCE || path.join(root, 'agent-runtime')
const started = Date.now()
const log = (...parts) => console.log(((Date.now() - started) / 1000).toFixed(1).padStart(6), ...parts.map(part => JSON.stringify(part)))
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (condition, ms) => { const end = Date.now() + ms; while (!condition() && Date.now() < end) await wait(100) }
const body = async request => { const parts = []; for await (const part of request) parts.push(part); return Buffer.concat(parts).toString() }
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))

const events = []
const calls = []
let stops = 0
const hub = http.createServer(async (request, response) => {
  const raw = await body(request)
  const data = raw ? JSON.parse(raw) : {}
  response.setHeader('content-type', 'application/json')
  if (request.url === '/record') {
    events.push(data)
    log('hook ', data.hook_event_name, JSON.stringify({ stop_hook_active: data.stop_hook_active, turn_id: data.turn_id,
      transcript: data.transcript_path && path.basename(data.transcript_path).slice(0, 12), last: data.last_assistant_message, prompt: data.prompt?.slice(0, 60) }))
    // What a Stop hook could read at this moment: is the answer, and the input before it, in the file yet?
    if (data.hook_event_name === 'Stop' && data.transcript_path) {
      const rows = fs.readFileSync(data.transcript_path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
        .filter(row => row.type === 'response_item' && row.payload.type === 'message').map(row => row.payload.role + ': ' + row.payload.content.map(part => part.text).join(' ').slice(0, 90))
      log('file ', JSON.stringify(rows.slice(-4)))
    }
    return response.end('{}')
  }
  calls.push({ url: request.url, data })
  // FORWARD: the real backend of hub.mjs gets the same call and decides what reaches the chats.
  if (process.env.FORWARD && request.url === '/notify') {
    const answer = await fetch(`${process.env.FORWARD}/internal/sessions/s-codex/notify`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-token': request.headers['x-agent-token'] }, body: raw })
    log('real hub answered', answer.status)
  }
  // The session agent reports a submitted prompt, which ends the tracking of an answered one.
  if (process.env.FORWARD && request.url === '/agenthub/turn' && data.event === 'prompt')
    await fetch(`${process.env.FORWARD}/internal/sessions/s-codex/turn-started`, { method: 'POST', headers: { 'x-agent-token': request.headers['x-agent-token'] } })
  log('hub  ', request.url, raw)
  if (request.url === '/agenthub/turn' && data.event === 'stop') {
    stops++
    if ((scenario === 'fleet' && stops === 1) || (scenario === 'fleetlate' && stops === 2))
      return response.end(JSON.stringify({ text: '[AgentHub: messages from other sessions arrived] FLEET please report' }))
  }
  response.end('{}')
})
const hubPort = await listen(hub)

let releaseReminder, releaseBusy, held = false
let reminderRequested = false
const model = http.createServer(async (request, response) => {
  const raw = await body(request)
  if (request.method !== 'POST' || !request.url.endsWith('/responses')) { response.statusCode = 404; return response.end('{}') }
  const data = JSON.parse(raw)
  const input = data.input || []
  let from = input.length
  while (from > 0 && input[from - 1].role !== 'assistant') from--
  const fresh = input.slice(from)
  // The reminder's tool round keeps the reminder in this window; its output decides then.
  const asked = JSON.stringify(fresh)
  const title = asked.includes('concise, single-line task title') || !data.tools?.length
  const reminder = asked.includes('Before you finish: is there a reusable')
  const outputs = fresh.filter(item => item.type === 'function_call_output' || item.type === 'custom_tool_call_output').length
  const say = text => ({ type: 'message', role: 'assistant', id: 'msg-' + Date.now(), content: [{ type: 'output_text', text }] })
  const names = (data.tools || []).map(tool => tool.name)
  const run = command => names.includes('exec_command')
    ? { type: 'function_call', call_id: 'call-' + Date.now(), name: 'exec_command', arguments: JSON.stringify({ cmd: command }) }
    : { type: 'function_call', call_id: 'call-' + Date.now(), name: 'shell_command', arguments: JSON.stringify({ command }) }
  let item = say('Title')
  if (!title) {
    const person = asked.includes('PERSON'), fleet = asked.includes('FLEET')
    if (scenario === (outputs ? 'busyanswer' : 'busytool') && !held) { held = true; await new Promise(resolve => { releaseBusy = resolve }) }
    if (person) item = say('ANSWER TO THE PERSON')
    else if (fleet) item = say('ANSWER TO THE AGENT')
    else if (reminder) {
      const first = !reminderRequested
      reminderRequested = true
      if (first) await wait(Number(process.env.REMINDER_MS || 0))
      if (first && ['person', 'personmid'].includes(scenario)) await new Promise(resolve => { releaseReminder = resolve })
      if (scenario === 'error') { log('model reminder -> 400'); response.statusCode = 400; return response.end(JSON.stringify({ error: { message: 'MODEL FAILED', type: 'invalid_request_error' } })) }
      item = first && scenario === 'personmid' ? run('sleep 4') : say(scenario === 'question' ? 'Shall I save it as a skill?' : 'Nothing new for the library.')
    } else item = outputs ? say('THE REAL ANSWER') : run('touch made-by-agent')
    log('model', [reminder && 'reminder', person && 'person', fleet && 'fleet', outputs && 'tool_result'].filter(Boolean).join('+') || 'prompt', '->', item.content?.[0].text || item.arguments)
  }
  response.setHeader('content-type', 'text/event-stream')
  for (const event of [{ type: 'response.created', response: { id: 'resp' } }, { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { id: 'resp', usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }])
    response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  response.end()
})
const modelPort = await listen(model)

const home = fs.mkdtempSync(path.join(process.env.PROOF_TMP || os.tmpdir(), 'reminder-codex-'))
const codexHome = path.join(home, '.codex'), work = path.join(home, 'work'), tmp = path.join(home, 'tmp')
for (const directory of [codexHome, work, tmp]) fs.mkdirSync(directory)
// The image keeps these as managed hooks in /etc/codex, which needs root. The same entries in the
// user's config run through the same engine; approvals are not under test and left out.
const recorder = `curl -s -X POST -H 'Content-Type: application/json' --data-binary @- http://127.0.0.1:${hubPort}/record`
const hooks = fs.readFileSync(path.join(runtime, 'codex', 'requirements.toml'), 'utf8')
  .split(/\n(?=\[\[hooks\.\w+\]\])/).slice(1).filter(block => !block.includes('policy-hook.js')).join('\n')
  .replaceAll('/opt/session-agent', runtime)
fs.writeFileSync(path.join(codexHome, 'config.toml'), `
check_for_update_on_startup = false
cli_auth_credentials_store = "file"
model = "gpt-5.4"
model_provider = "proof"
[model_providers.proof]
name = "proof"
base_url = "http://127.0.0.1:${modelPort}/v1"
wire_api = "responses"
env_key = "CODEX_API_KEY"
supports_websockets = false
request_max_retries = 0
[projects."${work}"]
trust_level = "trusted"
[features]
hooks = true
enable_request_compression = false
${['UserPromptSubmit', 'Stop', 'Interrupt'].map(name => `[[hooks.${name}]]\n[[hooks.${name}.hooks]]\ntype = "command"\ncommand = "${recorder} >/dev/null"\ntimeout = 10`).join('\n')}
${hooks}
`)
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|AGENTHUB|ANTHROPIC|CODEX|OPENAI)/.test(name)))
const unattended = scenario === 'unattended'
const flags = unattended ? "exec --sandbox danger-full-access --json --dangerously-bypass-hook-trust --skip-git-repo-check -- 'please do the work'"
  : '--no-alt-screen --no-daemon --sandbox danger-full-access --ask-for-approval never --dangerously-bypass-hook-trust'
const job = unattended && process.env.FORWARD
const launcher = job ? `node ${path.join(import.meta.dirname, 'run.cjs')} codex` : process.env.CODEX_BIN || 'codex'
const cli = spawn('script', ['-qfc', `stty cols 120 rows 40; exec ${launcher} ${flags}`, '/dev/null'], {
  cwd: work, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...inherited, HOME: home, CODEX_HOME: codexHome, TMPDIR: tmp, TERM: 'xterm-256color', CODEX_API_KEY: 'synthetic',
    ...(scenario.startsWith('busy') ? { AGENTHUB_SKILL_REMINDER: '0' } : {}), AGENTHUB_MODE: unattended ? 'autonomous' : 'interactive', AGENTHUB_PORT: String(hubPort), AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${hubPort}`, AGENTHUB_CALLBACK_TOKEN: 'proof-token-codex',
    ...(job ? { AGENTHUB_CALLBACK_URL: process.env.FORWARD + '/internal/sessions/job-codex', AGENTHUB_CALLBACK_TOKEN: 'job-token-codex', CODEX_BIN: process.env.CODEX_BIN || 'codex' } : {}) } })
let screen = ''
cli.stdout.on('data', data => {
  screen += data
  // script(1) has no terminal behind it, so the queries the TUI waits for are answered here.
  if (String(data).includes('\x1b[6n')) cli.stdin.write('\x1b[1;1R')
  if (String(data).includes('\x1b[c')) cli.stdin.write('\x1b[?62c')
})
const type = async text => { cli.stdin.write('\x1b[200~' + text + '\x1b[201~'); await wait(500); cli.stdin.write('\r') }
const userStops = () => events.filter(event => event.hook_event_name === 'Stop' && event.transcript_path)

try {
  if (unattended) await new Promise(resolve => cli.on('exit', resolve))
  else {
  await until(() => /Ask Codex to do anything|Use existing model/.test(screen), 15000)
  await wait(1500)
  if (/Use existing model/.test(screen)) { cli.stdin.write('2'); await wait(1500) }
  await type('please do the work')
  await until(() => reminderRequested || held || userStops().length >= 2, 40000)
  if (scenario.startsWith('busy')) { await wait(300); log('person types'); await type('PERSON has a question'); await wait(1500); releaseBusy(); await wait(4000) }
  if (scenario.startsWith('person')) { await wait(500); log('person types'); await type('PERSON has a question'); await wait(1500); releaseReminder() }
  await wait((scenario === 'personmid' ? 7000 : 3000) + Number(process.env.REMINDER_MS || 0))
  }
} finally {
  try { process.kill(-cli.pid, 'SIGKILL') } catch {}
  fs.writeFileSync(path.join(home, 'screen.txt'), screen)
}
console.log('\nsent to the hub as messages:')
for (const call of calls.filter(call => call.url === '/notify')) console.log('  ', JSON.stringify(call.data))
hub.closeAllConnections(); hub.close(); model.closeAllConnections(); model.close()
process.exit(0)
