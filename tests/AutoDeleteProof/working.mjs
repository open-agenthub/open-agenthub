// A session that deletes itself after a short idle time, with the real backend (sweep, stores, internal API)
// on PostgreSQL and the pinned Claude Code in the real common/server.js under proot. A mock model has it run
// one long command without output. A second session stays idle. The Kubernetes API is a stand-in with
// that one pod: deleting is what the backend does with its row. Settings: see README.md.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'

const { BACKEND_DLL, RUNTIME, PROOT, PSQL, DB, WORK } = process.env
const AFTER = Number(process.env.AFTER ?? 90), COMMAND = Number(process.env.COMMAND ?? 300)
const sleep = ms => new Promise(r => setTimeout(r, ms)), t0 = Date.now()
const say = text => console.log(`${String(Math.round((Date.now() - t0) / 1000)).padStart(4)} s  ${text}`)
const sql = q => execFileSync(PSQL, ['-h', '127.0.0.1', '-p', '54329', '-U', 'postgres', '-d', DB, '-tAc', q], { encoding: 'utf8' }).trim()
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)))
fs.rmSync(WORK, { recursive: true, force: true })
const home = path.join(WORK, 'home'), work = path.join(WORK, 'work'), tmp = path.join(WORK, 'tmp'), hubHome = path.join(WORK, 'hub')
for (const d of [path.join(home, '.claude'), work, tmp, path.join(hubHome, '.kube')]) fs.mkdirSync(d, { recursive: true })

// The working session has a pod until it is deleted; without one the hub starts it again.
let pod = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'session-works', namespace: 'x', uid: 'u1', resourceVersion: '1', creationTimestamp: new Date().toISOString(), labels: {} }, spec: { containers: [] }, status: { phase: 'Running', podIP: '127.0.0.1' } }
const kube = await listen(http.createServer((req, res) => {
  if (pod && /\/pods\/session-works(\?|$)/.test(req.url)) {
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(pod))
    if (req.method === 'DELETE') pod = null
    return
  }
  // Lists and deletes of a whole kind succeed on an empty namespace; a single object is not there.
  const list = /\/namespaces\/[^/]+\/[a-z]+(\?|$)/.test(req.url) && ['GET', 'DELETE'].includes(req.method)
  res.writeHead(list ? 200 : 404, { 'content-type': 'application/json' })
  res.end(JSON.stringify(list ? { kind: 'List', apiVersion: 'v1', metadata: { resourceVersion: '1' }, items: [] } : { kind: 'Status', status: 'Failure', reason: 'NotFound', code: 404 }))
}))
let toolDone = null
const model = await listen(http.createServer((req, res) => {
  let body = ''
  req.on('data', c => body += c).on('end', () => {
    let json = {}; try { json = JSON.parse(body) } catch {}
    if (!json.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })) }
    const answered = body.includes('"tool_result"'), ask = !answered && (json.tools || []).some(t => t.name === 'Bash')
    if (answered && !toolDone) { toolDone = Date.now(); say('the command is done, the agent answers') }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    ev('message_start', { message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })
    ev('content_block_start', { index: 0, content_block: ask ? { type: 'tool_use', id: 'toolu_' + crypto.randomUUID().replaceAll('-', ''), name: 'Bash', input: {} } : { type: 'text', text: '' } })
    ev('content_block_delta', { index: 0, delta: ask ? { type: 'input_json_delta', partial_json: JSON.stringify({ command: `for i in 1; do sleep ${COMMAND}; done`, description: 'Wait', timeout: 600000 }) } : { type: 'text_delta', text: 'DONE' } })
    ev('content_block_stop', { index: 0 }); ev('message_delta', { delta: { stop_reason: ask ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } }); ev('message_stop', {}); res.end()
  })
}))

fs.writeFileSync(path.join(hubHome, '.kube/config'), JSON.stringify({ apiVersion: 'v1', kind: 'Config', 'current-context': 't', clusters: [{ name: 't', cluster: { server: `http://127.0.0.1:${kube}` } }], users: [{ name: 'b', user: { token: 'x' } }], contexts: [{ name: 't', context: { cluster: 't', user: 'b' } }] }), { mode: 0o600 })
const pem = name => path.join(WORK, name)
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=proof', '-keyout', pem('dp.key'), '-out', pem('dp.crt')], { stdio: 'ignore' })
const spare = http.createServer(), spare2 = http.createServer(), hubPort = await listen(spare), agentPort = await listen(spare2)
await Promise.all([spare, spare2].map(s => new Promise(r => s.close(r))))
const hub = `http://127.0.0.1:${hubPort}`, log = fs.openSync(path.join(WORK, 'backend.log'), 'w'), children = []
const backend = spawn('dotnet', [BACKEND_DLL], { stdio: ['ignore', log, log], cwd: path.dirname(BACKEND_DLL), env: { ...process.env, HOME: hubHome, ASPNETCORE_URLS: hub, ASPNETCORE_ENVIRONMENT: 'Development',
  Auth__InsecureDevMode: 'true', ConnectionStrings__Postgres: `Host=127.0.0.1;Port=54329;Username=postgres;Database=${DB}`, AgentHub__CallbackBaseUrl: hub, AgentHub__AgentPort: '1', Browser__Enabled: 'false',
  DataProtection__CertificatePem: fs.readFileSync(pem('dp.crt'), 'utf8'), DataProtection__PrivateKeyPem: fs.readFileSync(pem('dp.key'), 'utf8') } })
children.push(backend)
process.on('exit', () => { for (const c of children) try { process.kill(c.spawnfile.endsWith('proot') ? -c.pid : c.pid, 'SIGKILL') } catch {} })
for (let i = 0; !await fetch(hub + '/healthz').then(r => r.ok, () => false); i++) { if (i > 300 || backend.exitCode !== null) throw new Error(fs.readFileSync(path.join(WORK, 'backend.log'), 'utf8').slice(-1500)); await sleep(200) }
say('backend up')

// Written directly, because the API refuses less than 5 minutes.
for (const id of ['works', 'idle'])
  sql(`INSERT INTO sessions (id, owner, title, mode, agent_session_id, agent, status, callback_token, auto_approve, auto_delete_after_seconds, auto_delete_from, last_activity_at, created_at, updated_at)
       VALUES ('${id}', 'dev', '${id}', 'Interactive', '${crypto.randomUUID()}', 'Claude', 'Paused', 'token-${id}', true, ${AFTER}, 'lastActivity', now(), now(), now())`)

const key = 'sk-ant-api03-' + 'x'.repeat(80)
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] }, projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }))
const settings = JSON.parse(execFileSync('bash', [path.join(RUNTIME, 'claude/hooks/mcp-policy-hook.sh'), '--settings'], { env: { ...process.env, RUNTIME: '/opt/session-agent', AGENTHUB_RUNTIME: '/opt/session-agent/claude/hooks' } }))
fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify({ ...settings, permissions: { defaultMode: 'default', allow: ['Bash'] } }))
execFileSync('git', ['init', '-q', work])
const agent = spawn(PROOT, ['--kill-on-exit', '-b', RUNTIME + ':/opt/session-agent', '-b', tmp + ':/tmp', 'node', '/opt/session-agent/server.js'], { cwd: work, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
  PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, TMPDIR: '/tmp', TERM: 'xterm-256color', LANG: 'C.UTF-8', AGENTHUB_PORT: String(agentPort), AGENTHUB_MODE: 'interactive', AGENTHUB_UI_MODE: 'terminal',
  AGENTHUB_WORKDIR: work, AGENTHUB_WORKSPACE_ROOT: work, AGENTHUB_CALLBACK_TOKEN: 'token-works', AGENTHUB_STATE_RESTORED: '0', AGENTHUB_SESSION_ID: 'works', AGENTHUB_SKILLS_SYNC_SECONDS: '0', AGENTHUB_RESUME: '0',
  AGENTHUB_FILE_ROOT: path.join(work, '.agenthub/files'), AGENTHUB_CALLBACK_URL: `${hub}/internal/sessions/works`, AGENTHUB_AUTO_APPROVE: '1', AGENTHUB_DRIVER: '/opt/session-agent/claude/driver.js',
  AGENTHUB_PROMPT: 'Wait for the build', ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: `http://127.0.0.1:${model}`, AGENTHUB_CLAUDE_SESSION_ID: crypto.randomUUID() } })
children.push(agent)
for (const s of [agent.stdout, agent.stderr]) s.on('data', d => fs.appendFileSync(path.join(WORK, 'agent.log'), d))
say(`agent started; both sessions delete themselves after ${AFTER} s, the command takes ${COMMAND} s`)

const alive = () => new Set(sql('SELECT id FROM sessions').split('\n').filter(Boolean)), gone = {}
let reports = 0, last = ''
for (const end = Date.now() + (COMMAND + AFTER + 240) * 1000; Date.now() < end && Object.keys(gone).length < 2;) {
  await sleep(1000)
  const at = sql(`SELECT coalesce(agent_working_at::text, '') FROM sessions WHERE id = 'works'`)
  if (at && at !== last) { reports++; last = at }
  const now = alive()
  for (const id of ['works', 'idle']) if (!now.has(id) && !gone[id]) { gone[id] = Date.now(); say(`"${id}" was deleted${id === 'works' ? (toolDone ? ` ${Math.round((Date.now() - toolDone) / 1000)} s after its command` : ' WHILE IT WORKED') : ''}`) }
}
say(`reports seen: ${reports}`)
const ok = gone.idle && gone.works && toolDone && gone.works - toolDone >= AFTER * 1000 - 2000 && gone.idle < toolDone
console.log(ok ? 'OK' : 'NOT AS EXPECTED')
process.exit(ok ? 0 : 1)
