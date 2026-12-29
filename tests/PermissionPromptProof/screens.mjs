// The real pinned Claude Code in a PTY, asked by a mock model to run a long Bash command: what the
// permission prompt draws and what the PermissionRequest hook is given, per source of the prompt.
// usage: RIG_HOME=<dir with clis/> [CALLS='[{"name":"Write","input":{…}}]'] node screens.mjs <hub-down|project-hook|plain> [cols] [rows] [label]
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
const H = process.env.RIG_HOME
const require = createRequire(path.join(H, 'x.js'))
const pty = require('/opt/session-agent/node_modules/node-pty')
const { Terminal } = require('@xterm/headless')
const [scenario, cols = '120', rows = '40', label = ''] = process.argv.slice(2)
const R = path.dirname(new URL(import.meta.url).pathname)
const RT = path.resolve(R, '../../agent-runtime')
const calls = process.env.CALLS ? JSON.parse(process.env.CALLS) : [{ name: 'Bash', input: JSON.parse(fs.readFileSync(path.join(R, 'bash.json'), 'utf8')) }]
const out = path.join(H, 'screens', `${scenario}-${cols}x${rows}${label && '-' + label}`); fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true })
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => body += c).on('end', () => {
    let json = {}; try { json = JSON.parse(body) } catch {}
    if (!json.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })) }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    const call = (json.tools || []).some(t => t.name === 'Bash') && !body.includes('"tool_result"')
    ev('message_start', { message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })
    const blocks = call ? calls.map(c => [{ type: 'tool_use', id: 'toolu_' + crypto.randomUUID().replaceAll('-', ''), name: c.name, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(c.input) }]) : [[{ type: 'text', text: '' }, { type: 'text_delta', text: 'DONE' }]]
    blocks.forEach(([content_block, delta], index) => { ev('content_block_start', { index, content_block }); ev('content_block_delta', { index, delta }); ev('content_block_stop', { index }) })
    ev('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } })
    ev('message_stop', {}); res.end()
  })
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const home = path.join(out, 'home'), work = path.join(out, 'work'); fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); fs.mkdirSync(work)
const key = 'sk-ant-api03-' + 'x'.repeat(80)
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] }, projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }))
// Auto mode, the CLI's default, would send an unmatched call to its classifier instead of asking.
let settings = { hooks: {}, permissions: { defaultMode: 'default' } }
if (scenario === 'hub-down') settings = JSON.parse(execFileSync('bash', [path.join(RT, 'claude/hooks/mcp-policy-hook.sh'), '--settings'], { env: { ...process.env, RUNTIME: RT, AGENTHUB_RUNTIME: path.join(RT, 'claude/hooks') } }))
if (scenario === 'project-hook') {
  const answer = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'Commands that read the release files need a second look.' } })
  fs.mkdirSync(path.join(work, '.claude'))
  fs.writeFileSync(path.join(work, '.claude/settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `echo '${answer}'` }] }] } }))
}
for (const e of ['PreToolUse', 'PermissionRequest', 'Notification']) (settings.hooks[e] ||= []).push({ hooks: [{ type: 'command', command: `cat >> ${out}/hooks.log; echo >> ${out}/hooks.log` }] })
fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify(settings))
const env = { PATH: path.join(H, 'clis/node_modules/.bin') + ':/usr/local/bin:/usr/bin:/bin', HOME: home, TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'C.UTF-8', ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
  // Nothing listens there: the state a pod is in while the hub is being replaced.
  AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:9/internal/sessions/s1', AGENTHUB_CALLBACK_TOKEN: 'rig', AGENTHUB_AUTO_APPROVE: '1', AGENTHUB_MODE: 'interactive', ...(process.env.HOOK_ENV ? JSON.parse(process.env.HOOK_ENV) : {}) }
const term = new Terminal({ cols: +cols, rows: +rows, allowProposedApi: true })
const p = pty.spawn('claude', [], { name: 'xterm-256color', cols: +cols, rows: +rows, cwd: work, env })
p.onData(d => term.write(d)); term.onData(d => p.write(d))
const screen = () => Array.from({ length: term.rows }, (_, y) => term.buffer.active.getLine(term.buffer.active.baseY + y)?.translateToString(true) ?? '')
const until = async (text, ms = 45000) => { const end = Date.now() + ms; while (Date.now() < end) { if (screen().join('\n').includes(text)) return true; await new Promise(r => setTimeout(r, 200)) } return false }
await until('for shortcuts'); await new Promise(r => setTimeout(r, 800))
p.write('\x1b[200~read the release files\x1b[201~'); await new Promise(r => setTimeout(r, 150)); p.write('\r')
const t0 = Date.now()
const shown = await until('❯ 1. Yes'); const ms = Date.now() - t0
await new Promise(r => setTimeout(r, 1200))
fs.writeFileSync(path.join(out, 'screen.json'), JSON.stringify(screen(), null, 1))
console.log(`=== ${scenario} ${cols}x${rows} prompt=${shown} after ${ms} ms\n` + screen().join('\n').trimEnd())
console.log('--- PermissionRequest', (fs.existsSync(path.join(out, 'hooks.log')) ? fs.readFileSync(path.join(out, 'hooks.log'), 'utf8') : '').split('\n').filter(l => l.includes('"PermissionRequest"')).join('\n'))
// KEYS: what the prompt does with keys, one entry sent repeatedly: '"\\u001b[5~"'
if (process.env.KEYS) {
  for (let i = 0; i < 8; i++) { p.write(JSON.parse(process.env.KEYS)); await new Promise(r => setTimeout(r, 250)) }
  console.log('--- after the keys\n' + screen().join('\n').trimEnd())
}
p.kill(); process.exit(0)
