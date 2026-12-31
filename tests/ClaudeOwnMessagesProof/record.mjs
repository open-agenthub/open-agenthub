// Lets the pinned Claude Code write its own messages into a transcript: background commands that
// finish, fail, are stopped and end during a turn, local commands, a shell line, a scheduled prompt,
// a compaction, and a person pasting such a block. See README.md.
// usage: XTERM=<dir with @xterm/headless> node record.mjs <outdir>
import fs from 'node:fs'
import http from 'node:http'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const pty = require(process.env.NODE_PTY || '/opt/session-agent/node_modules/node-pty')
const { Terminal } = require(path.join(process.env.XTERM || '.', 'node_modules/@xterm/headless'))
const out = path.resolve(process.argv[2] || 'out')
fs.mkdirSync(out, { recursive: true })
const home = fs.mkdtempSync(path.join(out, 'home-'))
const work = fs.mkdtempSync(path.join(out, 'work-'))

// The model does what the prompt says: "DO [<tool>, <input>]" becomes that call, everything else a
// short answer. $LAST is the id of the newest background command.
const textOf = message => typeof message?.content === 'string' ? message.content
  : (message?.content || []).map(part => part.text || '').join('\n')
let serial = 0
const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', chunk => { raw += chunk })
  req.on('end', () => {
    let body = {}
    try { body = JSON.parse(raw) } catch { /* a probe without a body */ }
    if (!body.stream) {
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ id: 'x', type: 'message', role: 'assistant', model: body.model || 'm', input_tokens: 10,
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }))
    }
    const last = body.messages?.at(-1)
    const answered = Array.isArray(last?.content) && last.content.some(part => part.type === 'tool_result')
    const order = answered ? null : /DO (\[.*\])/.exec(textOf(last))
    const ids = [...raw.matchAll(/running in background with ID: ([A-Za-z0-9_-]+)/g)]
    const call = order && (body.tools || []).length ? JSON.parse(order[1].replace('$LAST', ids.at(-1)?.[1] || '')) : null
    res.setHeader('content-type', 'text/event-stream')
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    send('message_start', { message: { id: 'msg_' + ++serial, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null,
      usage: { input_tokens: 100, output_tokens: 1 } } })
    if (call) {
      send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_' + serial, name: call[0], input: {} } })
      send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call[1]) } })
    } else {
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `Answer ${serial}.` } })
    }
    send('content_block_stop', { index: 0 })
    send('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } })
    send('message_stop', {})
    res.end()
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))

fs.mkdirSync(path.join(home, '.claude'))
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark',
  bypassPermissionsModeAccepted: true, customApiKeyResponses: { approved: ['synthetic-key-for-the-rig'.slice(-20)], rejected: [] },
  projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }))
fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify({ skipDangerousModePermissionPrompt: true }))
const term = new Terminal({ cols: 120, rows: 45, allowProposedApi: true })
fs.mkdirSync(path.join(home, '.claude/commands'))
fs.writeFileSync(path.join(home, '.claude/commands/say-it.md'), 'Say this: $ARGUMENTS\n')
const env = {
  PATH: process.env.PATH, HOME: home, TERM: 'xterm-256color', COLORTERM: 'truecolor', DISABLE_AUTOUPDATER: '1',
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'synthetic-key-for-the-rig', ANTHROPIC_MODEL: 'claude-opus-5-5' }

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const run = (command, extra = {}) => 'DO ' + JSON.stringify(['Bash', { command, description: extra.description || command, run_in_background: extra.background !== false }])

// Without a terminal, as chat mode and unattended sessions run: what does a person's prompt look like there?
async function headless(args, input) {
  const stream = input && fs.openSync(path.join(out, 'chat-stream.jsonl'), 'w')
  const cli = spawn('claude', ['--dangerously-skip-permissions', ...args], { cwd: work, env, stdio: ['pipe', stream || 'ignore', 'inherit'] })
  for (const text of input || []) { cli.stdin.write(line(text)); await wait(9000) }
  cli.stdin.end()
  await new Promise(resolve => cli.on('exit', resolve))
}
const line = text => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n'
await headless(['-p', 'Unattended prompt'])
await headless(['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json'], ['Chat mode prompt', run('sleep 1; echo chat', { description: 'From chat mode' }), run('sleep 1; exit 4', { description: 'Fails in chat mode' }), '/compact', 'After it'])
if (process.env.CHAT_ONLY) process.exit(0)
const child = pty.spawn('claude', ['--dangerously-skip-permissions'], { name: 'xterm-256color', cols: 120, rows: 45, cwd: work, env })
child.onData(data => term.write(data))
term.onData(data => child.write(data))
const screen = () => Array.from({ length: term.rows }, (_, y) => term.buffer.active.getLine(term.buffer.active.viewportY + y)?.translateToString(true) || '').join('\n')
const say = async (text, ms = 6000) => { child.write('\x1b[200~' + text + '\x1b[201~'); await wait(200); child.write('\r'); await wait(ms) }

for (let i = 0; i < 80 && !/for shortcuts|bypass permissions/.test(screen()); i++) await wait(500)
fs.writeFileSync(path.join(out, 'start.txt'), screen())
// The first turn starts before the tools are ready.
await say('Hello')
await say(run('sleep 2; echo built', { description: 'Build <the> "page" & more' }), 9000)
await say(run('sleep 2; echo broken; exit 3', { description: 'Run the checks' }), 9000)
await say(run('sleep 300', { description: 'Watch the log' }), 5000)
await say('DO ["TaskStop",{"task_id":"$LAST"}]', 7000)
// A person stops a command in the task list; the agent's own TaskStop above leaves no notification.
await say(run('sleep 301', { description: 'Serve the preview' }), 5000)
await say('/tasks', 3000)
fs.writeFileSync(path.join(out, 'tasks.txt'), screen())
child.write('x'); await wait(3000)
fs.writeFileSync(path.join(out, 'tasks-after.txt'), screen())
child.write('\x1b'); await wait(4000)
await say('DO ["Agent",{"description":"Look at the page","prompt":"Say hello","subagent_type":"general-purpose","run_in_background":true}]', 12000)
await say('DO ["Monitor",{"description":"Wait for the build","command":"sleep 1; echo ready","timeout_ms":20000,"persistent":false}]', 9000)
await say(run('sleep 1; echo early', { description: 'Finish during a turn' }), 100)
await say(run('sleep 6', { background: false, description: 'Keep the turn open' }), 14000)
await say('/model claude-sonnet-5-5', 4000); child.write('\r'); await wait(3000)
await say('/say-it hello there', 6000)
await say('/context', 5000)
await say('/usage', 5000); child.write('\x1b'); await wait(1500)
child.write('!'); await wait(300); await say('echo from the shell line', 5000)
child.write('\x1b'); await wait(500)
await say('<task-notification>\n<task-id>pasted</task-id>\n<status>completed</status>\n<summary>Pasted by a person</summary>\n</task-notification>')
await say('DO ["CronCreate",{"cron":"* * * * *","prompt":"Scheduled hello","recurring":false}]', 95000)
await say('/compact', 12000)
await say('And after the compaction?')
fs.writeFileSync(path.join(out, 'end.txt'), screen())
child.kill()
server.close()
const projects = path.join(home, '.claude/projects')
const files = fs.readdirSync(projects, { recursive: true }).filter(name => name.endsWith('.jsonl') && !name.includes('subagents'))
  .map(name => path.join(projects, name)).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)
fs.copyFileSync(files[0], path.join(out, 'transcript.jsonl'))
files.slice(1).forEach((file, index) => fs.copyFileSync(file, path.join(out, `headless-${index + 1}.jsonl`)))
console.log(files.length, 'transcripts')
process.exit(0)
