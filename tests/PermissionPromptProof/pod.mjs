// One session as a pod runs it, plus a stand-in hub that serves a built frontend: the pinned
// Claude Code in the real common/server.js under proot, with the hooks the entrypoint renders.
// A mock model asks for the commands in CALLS (default: bash.json) one after the other.
// startSession({ runtime, dist, scenario, dir }) → { url, log, close }
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { WebSocketServer, WebSocket } = require('/opt/session-agent/node_modules/ws')
const H = process.env.RIG_HOME
const R = path.dirname(new URL(import.meta.url).pathname)
export const call = JSON.parse(fs.readFileSync(path.join(R, 'bash.json'), 'utf8'))
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' }

export async function startSession({ runtime, dist, scenario, dir, input = call }) {
  fs.rmSync(dir, { recursive: true, force: true })
  const home = path.join(dir, 'home'), work = path.join(dir, 'work'), tmp = path.join(dir, 'tmp')
  for (const d of [path.join(home, '.claude'), work, tmp]) fs.mkdirSync(d, { recursive: true })
  const log = { waits: [], permission: [], toolResults: [], answers: 0 }
  // Listed once: a request picks one of the built files and never becomes a path itself.
  const pages = new Map(fs.readdirSync(dist, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
    .map(f => path.join(f.parentPath, f.name)).map(file => ['/' + path.relative(dist, file).split(path.sep).join('/'), file]))

  const model = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => body += c).on('end', () => {
      let json = {}; try { json = JSON.parse(body) } catch {}
      if (!json.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })) }
      const results = (json.messages || []).flatMap(m => Array.isArray(m.content) ? m.content : []).filter(b => b.type === 'tool_result')
      if (results.length) log.toolResults = results.map(r => JSON.stringify(r.content))
      // subagent: the main thread starts one, it asks for the command, then the main thread asks for it.
      const sub = JSON.stringify((json.messages || []).find(m => m.role === 'user') || '').includes('SUBTASK')
      const start = scenario === 'subagent' && !sub && !results.length
      const ask = (json.tools || []).some(t => t.name === 'Bash') && results.length < (scenario === 'subagent' && !sub ? 2 : 1)
      const agentTool = (json.tools || []).find(t => ['Agent', 'Task'].includes(t.name))?.name
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      ev('message_start', { message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      ev('content_block_start', { index: 0, content_block: ask ? { type: 'tool_use', id: 'toolu_' + crypto.randomUUID().replaceAll('-', ''), name: start ? agentTool : 'Bash', input: {} } : { type: 'text', text: '' } })
      ev('content_block_delta', { index: 0, delta: ask ? { type: 'input_json_delta', partial_json: JSON.stringify(start ? { description: 'Check', prompt: 'SUBTASK', subagent_type: 'general-purpose', run_in_background: false } : input) } : { type: 'text_delta', text: 'DONE' } })
      ev('content_block_stop', { index: 0 })
      ev('message_delta', { delta: { stop_reason: ask ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } })
      ev('message_stop', {}); res.end()
    })
  })

  const session = { id: 's1', title: 'Release check', agent: 'Claude', phase: 'Running', status: 'Running', mode: 'Interactive', uiMode: 'terminal', accessRole: 'Owner',
    autoApprove: scenario !== 'hub-request', createdAt: new Date().toISOString(), repos: [] }
  let request = null
  const hub = http.createServer((req, res) => {
    const url = req.url.split('?')[0]
    const json = (v, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)) }
    let body = ''
    req.on('data', c => body += c).on('end', () => {
      if (url === '/internal/sessions/s1/terminal-approval') {
        log.waits.push(JSON.parse(body))
        // Lose the first open and the first close independently.
        if (log.waits.filter(w => w.open === log.waits.at(-1).open).length === 1) return json({}, 503)
        return json({})
      }
      if (url === '/internal/sessions/s1/permission') {
        log.permission.push(JSON.parse(body))
        // hub-away: the hub is being replaced for the whole time; hub-blip: for two requests.
        if (['hub-away', 'subagent'].includes(scenario) || (scenario === 'hub-blip' && log.permission.length < 3)) { res.writeHead(503); return res.end() }
        if (scenario === 'hub-request') { request = { id: 'req1', tool: 'Bash', summary: 'Bash command', decision: null }; return json({ id: 'req1' }) }
        return json({ decision: 'allow' })
      }
      if (url === '/internal/sessions/s1/permission/req1') return json({ decision: request?.decision || 'pending' })
      if (url === '/api/sessions/s1/permissions') return json(request && !request.decision ? [request] : [])
      if (/^\/api\/sessions\/s1\/permissions\/req1/.test(url)) { request.decision = JSON.parse(body).decision; return json({ decision: request.decision }) }
      if (url.startsWith('/internal/')) return json({})
      if (url === '/api/config') return json({ authority: '' })
      if (url === '/api/sessions') return json([session])
      if (url === '/api/sessions/s1') return json(session)
      if (url === '/api/sessions/s1/conversation') return json({ source: 'native', entries: [], text: '', offset: 0, nextOffset: 0, length: 0, running: true })
      if (url.startsWith('/api/')) return json(/\/(messages|files|accounts|credentials|projects|sessions|shared|order|allowed)$/.test(url) ? [] : {})
      const file = pages.get(url) ?? pages.get('/index.html')
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' }); fs.createReadStream(file).pipe(res)
    })
  })
  const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'tty' })
  hub.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, client => {
    if (!req.url.startsWith('/ws/sessions/s1/terminal')) return
    const upstream = new WebSocket(`ws://127.0.0.1:${agentPort}/`, 'tty'), waiting = []
    upstream.on('open', () => { for (const m of waiting.splice(0)) upstream.send(m) }).on('error', () => client.close()).on('close', () => client.close())
    upstream.on('message', (d, binary) => client.readyState === 1 && client.send(binary ? d : d.toString()))
    client.on('message', d => upstream.readyState === 1 ? upstream.send(d.toString()) : waiting.push(d.toString())).on('close', () => upstream.close())
  }))
  // Free ports: a run must never reach an agent another run left behind.
  const spare = http.createServer()
  const [hubPort, modelPort, agentPort] = await Promise.all([hub, model, spare].map(s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)))))
  await new Promise(r => spare.close(r))

  const key = 'sk-ant-api03-' + 'x'.repeat(80)
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] }, projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }))
  const settings = JSON.parse(execFileSync('bash', [path.join(runtime, 'claude/hooks/mcp-policy-hook.sh'), '--settings'], { env: { ...process.env, RUNTIME: '/opt/session-agent', AGENTHUB_RUNTIME: '/opt/session-agent/claude/hooks' } }))
  fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify({ ...settings, permissions: { defaultMode: 'default' } }))
  if (['project-hook', 'unattended'].includes(scenario)) {
    const answer = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'Commands that read the release files need a second look.' } })
    fs.mkdirSync(path.join(work, '.claude'))
    fs.writeFileSync(path.join(work, '.claude/settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `echo '${answer}'` }] }] } }))
  }
  execFileSync('git', ['init', '-q', work])
  const env = { PATH: path.join(H, 'clis/node_modules/.bin') + ':/usr/local/bin:/usr/bin:/bin', HOME: home, TMPDIR: '/tmp', TERM: 'xterm-256color', LANG: 'C.UTF-8',
    AGENTHUB_PORT: String(agentPort), AGENTHUB_PERMISSION_RETRY_SECONDS: '9', AGENTHUB_MODE: 'interactive', AGENTHUB_UI_MODE: 'terminal', AGENTHUB_WORKDIR: work, AGENTHUB_WORKSPACE_ROOT: work, AGENTHUB_CALLBACK_TOKEN: 'rig-token',
    AGENTHUB_STATE_RESTORED: '0', AGENTHUB_SESSION_ID: 's1', AGENTHUB_SKILLS_SYNC_SECONDS: '0', AGENTHUB_RESUME: '0', AGENTHUB_FILE_ROOT: path.join(work, '.agenthub/files'),
    AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${hubPort}/internal/sessions/s1`, AGENTHUB_AUTO_APPROVE: session.autoApprove ? '1' : '0',
    AGENTHUB_DRIVER: '/opt/session-agent/claude/driver.js', ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelPort}`, AGENTHUB_CLAUDE_SESSION_ID: crypto.randomUUID() }
  if (scenario === 'unattended') env.AGENTHUB_PROMPT = 'Read the release files'
  const child = spawn(path.join(H, 'proot/proot'), ['--kill-on-exit', '-b', runtime + ':/opt/session-agent', '-b', tmp + ':/tmp', 'node', '/opt/session-agent/server.js'], { cwd: work, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = new Promise(r => child.on('exit', r))
  for (const stream of [child.stdout, child.stderr]) stream.on('data', d => fs.appendFileSync(path.join(dir, 'agent.log'), d))
  return { agentPort, url: `http://127.0.0.1:${hubPort}/s/s1`, log, close: async () => { process.kill(-child.pid, 'SIGKILL'); await exited; hub.close(); model.close(); hub.closeAllConnections(); model.closeAllConnections() } }
}
