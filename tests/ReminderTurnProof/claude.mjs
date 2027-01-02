// What the real Claude Code reports to the hub around the skill reminder's turn (#1090).
// The CLI runs in a PTY with the runtime's own hook settings, a stand-in Messages API and a
// stand-in hub that records every call. A recorder hook beside them prints each raw payload.
//
//   node claude.mjs <scenario>
//
// plain     work, answer, reminder turn, then the idle notification
// person    a person writes into the terminal while the reminder's turn runs
// question  the reminder's turn ends in a written question
// error     the reminder's turn fails at the model
// fleet     a message from another agent continues the turn together with the reminder
// fleetlate the message arrives during the reminder's turn and continues that one
// personmid a person writes while the reminder's turn still has a tool call to make
// failed    the model fails before it has answered at all (#1114)
// busytool  a person writes into an ordinary turn that still has a tool call to make (#1121)
// busyanswer the same while the turn's last answer is being written
// busytwo   like busyanswer with two messages, one after the other
// busyagent like busyanswer, but a message of another agent arrives (PRIORITY=1: with priority)
// busytask  like busyanswer, but a background command ends
// busymixed a background command ends, then a person writes
// skill     the agent opens a skill in the reminder's turn before it answers
// unattended  an autonomous run (claude -p): which text is the last one of the run
// priority  another agent's priority message is appended to the reminder's turn by the fleet mod
import { execFileSync, spawn } from 'node:child_process'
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
const inbox = []
const hub = http.createServer(async (request, response) => {
  const raw = await body(request)
  const data = raw ? JSON.parse(raw) : {}
  response.setHeader('content-type', 'application/json')
  if (request.url === '/record') {
    events.push(data)
    // What a Stop hook could read at this moment about a prompt that still waits.
    if (data.hook_event_name === 'Stop' && data.transcript_path) log('queue', fs.readFileSync(data.transcript_path, 'utf8').split('\n').filter(Boolean)
      .map(line => JSON.parse(line)).filter(row => row.type === 'queue-operation').map(row => row.operation + (row.content === undefined ? '' : row.content === personText ? ' (the message as written)' : ' ' + JSON.stringify(row.content.slice(0, 120)) + ' ' + row.content.length)).join(', ') || 'empty')
    log('hook ', data.hook_event_name, JSON.stringify({ stop_hook_active: data.stop_hook_active, type: data.notification_type,
      last: data.last_assistant_message, prompt: data.prompt, error: data.error, prompt_id: data.prompt_id, tasks: data.background_tasks?.length }))
    return response.end('{}')
  }
  if (request.url.startsWith('/agenthub/mod/')) {
    if (request.url.endsWith('/inbox')) return response.end(JSON.stringify({ messages: inbox.splice(0) }))
    if (request.url.endsWith('/ack')) { log('hub  ', request.url, raw); return response.end(JSON.stringify({ accepted: data.results.map(entry => entry.id) })) }
    return response.end('{"messages":[]}')
  }
  calls.push({ url: request.url, data })
  // FORWARD: the real backend of hub.mjs gets the same call and decides what reaches the chats.
  if (process.env.FORWARD && request.url === '/notify') {
    const answer = await fetch(`${process.env.FORWARD}/internal/sessions/s-claude/notify`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-token': request.headers['x-agent-token'] }, body: raw })
    log('real hub answered', answer.status)
  }
  // The session agent reports a submitted prompt, which ends the tracking of an answered one.
  if (process.env.FORWARD && request.url === '/agenthub/turn' && data.event === 'prompt')
    await fetch(`${process.env.FORWARD}/internal/sessions/s-claude/turn-started`, { method: 'POST', headers: { 'x-agent-token': request.headers['x-agent-token'] } })
  log('hub  ', request.url, raw)
  // The session agent's answer to a Stop: waiting messages become the continuation.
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
  if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) {
    response.setHeader('content-type', 'application/json')
    return response.end(JSON.stringify({ input_tokens: 10 }))
  }
  const data = JSON.parse(raw)
  // Everything after the last assistant message is what this request answers.
  const messages = data.messages
  let from = messages.length
  while (from > 0 && messages[from - 1].role !== 'assistant') from--
  const asked = JSON.stringify(messages.slice(from))
  const side = !data.tools?.length || asked.includes('ONLY the suggestion')
  const reminder = asked.includes('Before you finish: is there a reusable')
  let blocks = [{ type: 'text', text: 'side answer' }]
  let kind = 'side'
  if (!side) {
    const person = asked.includes('PERSON'), fleet = asked.includes('FLEET')
    kind = [reminder && 'reminder', person && 'person', fleet && 'fleet', asked.includes('tool_result') && 'tool_result'].filter(Boolean).join('+') || 'prompt'
    if (scenario === (asked.includes('tool_result') && scenario !== 'busytool' ? scenario : 'busytool') && !held) { held = true; await new Promise(resolve => { releaseBusy = resolve }) }
    if (scenario === 'failed') { log('model', kind, '-> 400'); response.statusCode = 400; response.setHeader('content-type', 'application/json')
      return response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'MODEL FAILED' } })) }
    // How long the answer to the person takes. The "done" notice of the turn before it waits three seconds.
    if (person && scenario === 'busyanswer') await wait(Number(process.env.PERSON_MS || 0))
    if (person) blocks = [{ type: 'text', text: 'ANSWER TO THE PERSON' }]
    else if (fleet) blocks = [{ type: 'text', text: 'ANSWER TO THE AGENT' }]
    else if (reminder && asked.includes('tool_result')) blocks = [{ type: 'text', text: 'Nothing new for the library.' }]
    else if (reminder) {
      reminderRequested = true
      await wait(Number(process.env.REMINDER_MS || 0))
      if (['person', 'personmid', 'priority'].includes(scenario)) await new Promise(resolve => { releaseReminder = resolve })
      if (scenario === 'error') { log('model', kind, '-> 400'); response.statusCode = 400; response.setHeader('content-type', 'application/json')
        return response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'MODEL FAILED' } })) }
      if (scenario === 'skill') blocks = [{ type: 'tool_use', id: 'toolu_' + Date.now(), name: 'Skill', input: { skill: 'proof-skill' } }]
      else if (['personmid', 'priority'].includes(scenario)) blocks = [{ type: 'tool_use', id: 'toolu_' + Date.now(), name: 'Bash', input: { command: 'sleep 4', description: 'Wait' } }]
      else blocks = [{ type: 'text', text: scenario === 'question' ? 'Shall I save it as a skill?' : 'Nothing new for the library.' }]
    } else if (asked.includes('tool_result')) blocks = [{ type: 'text', text: reminderRequested ? 'Nothing new for the library.' : 'THE REAL ANSWER' }]
    else blocks = [{ type: 'tool_use', id: 'toolu_' + Date.now(), name: 'Bash', input: ['busytask', 'busymixed'].includes(scenario) && !held ? { command: 'sleep 2', description: 'Wait', run_in_background: true } : { command: 'touch made-by-agent', description: 'Create a file' } }]
  }
  if (!side) log('model', kind, '->', blocks[0].text || blocks[0].name)
  const message = { id: 'msg_' + Date.now(), type: 'message', role: 'assistant', model: data.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } }
  const reason = blocks[0].type === 'tool_use' ? 'tool_use' : 'end_turn'
  if (!data.stream) { response.setHeader('content-type', 'application/json'); return response.end(JSON.stringify({ ...message, content: blocks, stop_reason: reason })) }
  response.setHeader('content-type', 'text/event-stream')
  const event = (type, fields) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
  event('message_start', { message })
  blocks.forEach((block, index) => {
    event('content_block_start', { index, content_block: block.type === 'text' ? { type: 'text', text: '' } : { ...block, input: {} } })
    event('content_block_delta', { index, delta: block.type === 'text' ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
    event('content_block_stop', { index })
  })
  event('message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 5 } })
  event('message_stop', {})
  response.end()
})
const modelPort = await listen(model)

const home = fs.mkdtempSync(path.join(process.env.PROOF_TMP || os.tmpdir(), 'reminder-claude-'))
const work = path.join(home, 'work')
const tmp = path.join(home, 'tmp')
fs.mkdirSync(work); fs.mkdirSync(tmp)
fs.mkdirSync(path.join(home, 'skills', 'proof-skill'), { recursive: true })
fs.writeFileSync(path.join(home, 'skills', 'proof-skill', 'SKILL.md'), '---\nname: proof-skill\ndescription: Proof\n---\nSKILL TEXT\n')
// A 1x1 picture, as a file sent from chat arrives in the workspace.
const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
for (const name of ['PERSON-photo.png', 'second one.png']) fs.writeFileSync(path.join(work, name), picture)
fs.writeFileSync(path.join(work, 'report.pdf'), '%PDF-1.4\n%%EOF\n')
const key = 'sk-ant-api03-' + 'x'.repeat(80)
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark',
  // The CLI's own setting; a minute by default.
  messageIdleNotifThresholdMs: Number(process.env.IDLE_MS || 60000),
  customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
  projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }))

const hooksDir = path.join(runtime, 'claude', 'hooks')
const settings = JSON.parse(execFileSync('bash', [path.join(hooksDir, 'mcp-policy-hook.sh'), '--settings'],
  { env: { PATH: process.env.PATH, RUNTIME: runtime, AGENTHUB_RUNTIME: hooksDir }, encoding: 'utf8' }))
// Approvals are not under test here; --allowedTools answers them.
delete settings.hooks.PreToolUse
// The image sets the execute bit (claude/Dockerfile); a checkout does not have it.
for (const entry of settings.hooks.Notification) for (const hook of entry.hooks) hook.command = `bash '${hook.command}'`
const recorder = `curl -s -X POST -H 'Content-Type: application/json' --data-binary @- http://127.0.0.1:${hubPort}/record >/dev/null`
for (const name of ['UserPromptSubmit', 'Stop', 'StopFailure', 'Notification'])
  (settings.hooks[name] ||= []).unshift({ hooks: [{ type: 'command', command: recorder }] })
const mod = path.join(home, 'agenthub-fleet')
fs.cpSync(path.join(runtime, 'claude', 'mods', 'agenthub-fleet'), mod, { recursive: true })
const register = path.join(mod, 'hooks', 'register.js')
fs.writeFileSync(register, fs.readFileSync(register, 'utf8').replaceAll('127.0.0.1:7681', '127.0.0.1:' + hubPort))
const settingsFile = path.join(home, 'runtime-settings.json')
fs.writeFileSync(settingsFile, JSON.stringify(settings))

const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|AGENTHUB|ANTHROPIC)/.test(name)))
// An unattended run reports its end through the real session agent, straight to the real backend.
const job = scenario === 'unattended' && process.env.FORWARD
const sessionId = crypto.randomUUID()
const launcher = job ? `node ${path.join(import.meta.dirname, 'run.cjs')} claude --session-id ${sessionId}` : process.env.CLAUDE_BIN || 'claude'
const cli = spawn('script', ['-qfc', `stty cols 120 rows 40; exec ${launcher} --settings ${settingsFile} --plugin-dir ${mod} --allowedTools Bash,Skill${scenario === 'unattended' ? " -p 'please do the work'" : ''}`, '/dev/null'], {
  cwd: work, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...inherited, HOME: home, CLAUDE_CONFIG_DIR: home, TMPDIR: tmp, TERM: 'xterm-256color', ANTHROPIC_API_KEY: key,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelPort}`, ...(scenario.startsWith('busy') ? { AGENTHUB_SKILL_REMINDER: '0' } : {}), AGENTHUB_MODE: scenario === 'unattended' ? 'autonomous' : 'interactive', AGENTHUB_MOD_TOKEN: 'mod', AGENTHUB_PORT: String(hubPort),
    AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${hubPort}`, AGENTHUB_CALLBACK_TOKEN: 'proof-token-claude',
    ...(job ? { AGENTHUB_CALLBACK_URL: process.env.FORWARD + '/internal/sessions/job-claude', AGENTHUB_CALLBACK_TOKEN: 'job-token-claude', AGENTHUB_CLAUDE_SESSION_ID: sessionId,
      // The session agent looks for the transcript where a pod has it, in $HOME/.claude.
      CLAUDE_CONFIG_DIR: undefined, CLAUDE_BIN: process.env.CLAUDE_BIN || 'claude' } : {}) } })
let screen = ''
cli.stdout.on('data', data => { screen += data })
// With FORWARD a message comes from Telegram, and the hub notes it before it is typed. CHAT=first: the prompt
// of the running turn, and what waits was typed in the web. CHAT=both: both. Otherwise the one that waits.
// VIA=slack: the Slack thread instead. Files are in the workspace already, so the hub only notes that message.
const fromChat = async text => {
  if (!process.env.FORWARD) return
  const post = (route, sent) => fetch(process.env.FORWARD + route, { method: 'POST', body: sent })
  const slack = process.env.VIA === 'slack'
  if (text.startsWith('/')) await post(`/__begin/s-claude/${slack ? 'slack' : 'telegram'}`, text)
  else if (slack) await post('/__slack/envelope', JSON.stringify({ event: { type: 'message', user: 'U_ALICE', channel: 'C0PROOF', ts: '1700000001.000001', thread_ts: '1700000000.000100', text } }))
  else await post('/__tg/update', JSON.stringify({ message: { chat: { id: 5 }, message_id: 100, message_thread_id: 11, text } }))
  await wait(2500)
}
// PERSON_TEXT=lines|long: whether the waiting row holds the message as it was written.
const personText = { lines: 'PERSON has a question\nwith a second line\n\nand ünïcode 😀', long: 'PERSON ' + 'word '.repeat(500).trim(),
  image: path.join(work, 'PERSON-photo.png') + ' PERSON what is this?', photo: path.join(work, 'PERSON-photo.png'), pdf: path.join(work, 'report.pdf') + ' PERSON please read',
  images: path.join(work, 'PERSON-photo.png') + ' ' + path.join(work, 'second one.png').replaceAll(' ', '\\ ') + ' PERSON compare' }[process.env.PERSON_TEXT] || 'PERSON has a question'
const type = async text => { cli.stdin.write(process.env.PASTE ? '\x1b[200~' + text + '\x1b[201~' : text); await wait(400); cli.stdin.write('\r') }

try {
  if (scenario === 'unattended') await new Promise(resolve => cli.on('exit', resolve))
  else {
  await until(() => /\? for shortcuts|❯/.test(screen), 40000)
  await wait(2500)
  if (process.env.CHAT) await fromChat('please do the work')
  await type('please do the work')
  await until(() => reminderRequested || held || scenario === 'failed' || events.filter(event => event.hook_event_name === 'Stop').length >= 2, 40000)
  if (scenario.startsWith('busy')) {
    await wait(300)
    if (process.env.CHAT !== 'first') await fromChat(personText)
    if (scenario === 'busyagent') inbox.push({ id: 'm-1', from: 'child-1', fromTitle: 'Worker', body: 'FLEET please report', priority: process.env.PRIORITY === '1', interrupt: false })
    else if (scenario === 'busymixed') { await wait(4000); log('person types'); await type(personText) }
    else if (scenario !== 'busytask') { log('person types'); await type(personText) }
    // TWICE=1: the same message once more.
    if (process.env.TWICE) { await wait(600); await type(personText) }
    if (scenario === 'busytwo') { await wait(500); await type('PERSON asks again') }
    if (scenario === 'busytask' || scenario === 'busyagent') await wait(4000)
    await wait(1500)
    releaseBusy()
  }
  if (scenario === 'priority') {
    await wait(300)
    inbox.push({ id: 'm-1', from: 'child-1', fromTitle: 'Worker', body: 'FLEET please report', priority: true, interrupt: false })
    releaseReminder()
  }
  if (scenario.startsWith('person')) { await wait(500); log('person types'); await type('PERSON has a question'); await wait(1500); releaseReminder() }
  const idle = () => events.some(event => event.hook_event_name === 'Notification')
  await until(idle, 90000)
  await wait(3000)
  }
} finally {
  try { process.kill(-cli.pid, 'SIGKILL') } catch {}
  fs.writeFileSync(path.join(home, 'screen.txt'), screen)
}
console.log('\nsent to the hub as messages:')
for (const call of calls.filter(call => call.url === '/notify')) console.log('  ', JSON.stringify(call.data))
const transcript = events.find(event => event.transcript_path)?.transcript_path
console.log('\ntranscript rows:')
for (const line of fs.readFileSync(transcript, 'utf8').split('\n').filter(Boolean)) {
  const row = JSON.parse(line)
  if (['user', 'assistant', 'attachment', 'system', 'queue-operation'].includes(row.type))
    console.log('  ', row.type, JSON.stringify({ meta: row.isMeta, sub: row.subtype, op: row.operation, origin: row.origin, sourceToolUseID: row.sourceToolUseID, apiError: row.isApiErrorMessage, promptId: row.promptId, body: row.message?.content ?? row.attachment ?? row.content }).slice(0, 330))
}
hub.closeAllConnections(); hub.close(); model.closeAllConnections(); model.close()
process.exit(0)
