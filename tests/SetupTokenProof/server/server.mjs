// The real session server and the real Claude Code on a made-up setup token, with a stand-in hub and provider.
//   node server/server.mjs life | nomod <policy answer: empty|404|403|none>
import assert from 'node:assert/strict'; import crypto from 'node:crypto'; import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path'; import { execFileSync, spawn } from 'node:child_process'
import { T, LOGINFILE, oneLine, env as cliEnv, events, clear, setMode, dir, home, filesWith } from '../cli/lib.mjs'
const [which, policy = 'none'] = process.argv.slice(2), RUNTIME = path.resolve(process.env.AGENT), PROXY = +(process.env.PROXY_PORT || 18443), HUB = 18801, PORT = 18802, E = process.env.EVENTS || 'events2.jsonl'
const sleep = ms => new Promise(r => setTimeout(r, ms)), t0 = Date.now(), say = (...a) => console.log(oneLine(((Date.now() - t0) / 1000).toFixed(0).padStart(4) + 's ' + a.join(' ')))
const until = async (f, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await sleep(200) } return false }

// The runtime as the image has it, with the mod talking to this server and not to the one of the pod (port 7681).
const rt = dir + 'rt'; fs.rmSync(rt, { recursive: true, force: true }); fs.mkdirSync(rt)
for (const d of ['common', 'claude', 'files', 'browser']) if (fs.existsSync(path.join(RUNTIME, d))) fs.cpSync(path.join(RUNTIME, d), path.join(rt, d), { recursive: true })
fs.copyFileSync(path.join(RUNTIME, 'session-agent/server.js'), rt + '/server.js'); fs.copyFileSync(path.join(RUNTIME, 'session-agent/package.json'), rt + '/package.json')
fs.cpSync(path.join(RUNTIME, 'session-agent/node_modules'), rt + '/node_modules', { recursive: true, dereference: true }); fs.rmSync(rt + '/node_modules/node-pty', { recursive: true, force: true })
fs.cpSync(process.env.NODE_PTY || '/opt/session-agent/node_modules/node-pty', rt + '/node_modules/node-pty', { recursive: true })
for (const f of fs.readdirSync(rt + '/claude/mods/agenthub-fleet/hooks')) { const p = rt + '/claude/mods/agenthub-fleet/hooks/' + f; if (fs.statSync(p).isFile()) fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replaceAll('127.0.0.1:7681', '127.0.0.1:' + PORT)) }

const posts = [], inbox = []; let stored = ''
http.createServer((q, s) => { let b = ''; q.on('data', x => b += x); q.on('end', () => { const p = q.url.replace('/internal/sessions/s1', '').split('?')[0]; if (q.method !== 'GET') posts.push({ path: p, body: b, at: Date.now() }); if (/scrollback|transcript/.test(p)) stored += b
  s.setHeader('content-type', 'application/json'); s.end(p === '/permission' || p === '/agent-policy' || p === '/mcp-policy' ? '{"decision":"allow","allowed":true}' : p === '/messages' && q.method === 'GET' ? JSON.stringify({ messages: inbox.splice(0, 4) }) : '{}') }) }).listen(HUB, '127.0.0.1')

const d = home('server-' + which + '-' + policy), secret = d + '/mounted.json', file = token => JSON.stringify({ claudeSetupToken: { token, expiresAt: '2027-12-01' } }); fs.writeFileSync(secret, file(T.SETUP), { mode: 0o600 })
const tmp = fs.mkdtempSync(dir + 'tmp-'), bin = d + '/bin'; fs.mkdirSync(bin); fs.symlinkSync(process.env.CLAUDE_BIN, bin + '/claude')
// The hooks as the entrypoint writes them: without the extension a turn's end is known from them alone.
fs.writeFileSync(d + '/.claude/settings.json', execFileSync(process.env.PROOT, ['-b', rt + ':/opt/session-agent', 'bash', '/opt/session-agent/claude/hooks/mcp-policy-hook.sh', '--settings'], { env: { PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', HOME: d, AGENTHUB_RUNTIME: '/opt/session-agent/claude/hooks' } }))
clear(E); await setMode('policy=' + policy, PROXY)
const proc = spawn(process.env.PROOT, ['-b', rt + ':/opt/session-agent', '-b', tmp + ':/tmp', process.execPath, '/opt/session-agent/server.js'], { cwd: d + '/work', detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...cliEnv(d, {}, PROXY), PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/bin:/bin', TMPDIR: '/tmp',
  AGENTHUB_DRIVER: '/opt/session-agent/claude/driver.js', AGENTHUB_MODE: 'interactive', AGENTHUB_PORT: String(PORT), AGENTHUB_SESSION_ID: 's1', AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${HUB}/internal/sessions/s1`, AGENTHUB_CALLBACK_TOKEN: 'rig-token', AGENTHUB_WORKDIR: d + '/work', AGENTHUB_WORKSPACE_ROOT: d + '/work', AGENTHUB_SKILLS_SYNC_SECONDS: '0', AGENTHUB_MOD_NEXT_TURN: '1',
  AGENTHUB_AUTH_MODE: 'subscription', AGENTHUB_CLAUDE_MOUNT: secret, AGENTHUB_PROMPT: 'hello', AGENTHUB_CLAUDE_SESSION_ID: crypto.randomUUID(), AGENTHUB_MOD_TOKEN: 'rig-mod-token', CLAUDE_CODE_MAX_RETRIES: '1', CLAUDE_CODE_PLUGIN_DIRS: '/opt/session-agent/claude/mods/agenthub-fleet', ...(process.env.WITH_KEY ? { ANTHROPIC_API_KEY: T.KEY } : {}) } })
let log = ''; proc.stdout.on('data', x => log += x); proc.stderr.on('data', x => log += x)
let screen = '', ws; async function connect() { ws = new WebSocket(`ws://127.0.0.1:${PORT}/`, 'tty'); ws.onmessage = m => { try { const j = JSON.parse(m.data); screen += typeof j.data === 'string' ? j.data : '' } catch { screen += m.data } }; return new Promise(r => { ws.onopen = () => r(true); ws.onerror = () => r(false) }) }
const calls = () => events(E).filter(e => e.path === '/v1/messages').map(e => e.who), api = (p, method, body, h = {}) => fetch(`http://127.0.0.1:${PORT}${p}`, { method, body, headers: { 'X-Agent-Token': 'rig-token', 'Content-Type': 'application/json', ...h } })
const type = async s => { for (const c of s) { ws.send(JSON.stringify({ type: 'input', data: c })); await sleep(20) } await sleep(400); ws.send(JSON.stringify({ type: 'input', data: '\r' })) }
const turn = async s => { const n = calls().length; await type(s); const ok = await until(() => calls().length > n); await sleep(2500); return ok ? [...new Set(calls().slice(n))].join(',') : 'NO CALL' }
const push = async body => { const n = calls().length, r = await api('/agenthub/credentials', 'PUT', body, { 'X-Agent-Provider': 'Claude' }); await sleep(7000); return r.status + ' ' + JSON.stringify(await r.json()) + (calls().length > n ? ' (calls during the restart: ' + [...new Set(calls().slice(n))] + ')' : '') }
const told = p => posts.filter(x => x.path === p).map(x => x.body), credential = d + '/.claude/.credentials.json'
try {
  assert.ok(await until(() => calls().length > 0, 60000), 'no first call: ' + log.slice(-1500)); await sleep(3000); assert.ok(await connect(), 'no terminal')
  say('start' + (process.env.WITH_KEY ? ', with an API key in the pod as well' : '') + ':', [...new Set(calls())].join(','))
  if (which === 'life') {
    say('turn:', await turn('second')); say('token in files under HOME:', filesWith(d, T.SETUP).filter(f => f !== 'mounted.json').join(',') || 'none')
    say('replaced by another token:', await push(file(T.SETUP2))); say('turn:', await turn('third'), '| login file:', fs.existsSync(credential))
    say('switched to a sign-in:', await push(JSON.stringify(LOGINFILE()))); say('turn:', await turn('fourth'), '| login file:', fs.existsSync(credential), '| mark:', fs.existsSync(d + '/.agenthub/claude-setup-token'))
    say('back to the token:', await push(file(T.SETUP))); say('turn:', await turn('fifth'), '| login file:', fs.existsSync(credential), '| mark:', fs.existsSync(d + '/.agenthub/claude-setup-token'))
    await type('the token is ' + T.SETUP + ' RUNTOOL'); await sleep(7000); const replay = await (await api('/agenthub/transcript', 'GET')).text().catch(() => ''); say('token in what people read after it was typed: uploads', stored.includes(T.SETUP), '| answer of the transcript route', replay.includes(T.SETUP), '| the word before it arrived:', (stored + replay).includes('the token is'))
    for (const code of ['403', '401']) { posts.length = 0; await setMode('policy=' + policy + '&SETUP=' + code, PROXY); await turn('sixth'); await until(() => told('/setup-token-refused').length, 15000); await turn('seventh'); say('provider answers ' + code + ':', 'refusals reported', told('/setup-token-refused').length, '| fingerprint right', told('/setup-token-refused').every(b => JSON.parse(b).fingerprint === crypto.createHash('sha256').update(T.SETUP).digest('hex')), '| notices', told('/runtime-notices').join(' ') || '-'); if (code === '403') { await setMode('policy=' + policy, PROXY); await push(file(T.SETUP)) } }
    await setMode('policy=' + policy, PROXY); posts.length = 0; say('a new token after the refusal:', await push(file(T.SETUP2))); say('turn:', await turn('eighth'), '| notices', told('/runtime-notices').join(' ') || '-')
    say('token in any request to the hub:', posts.some(p => p.body.includes(T.SETUP) || p.body.includes(T.SETUP2)), '| in the log of the pod:', log.includes(T.SETUP) || log.includes(T.SETUP2))
  } else {
    await sleep(Math.max(0, 75000 - (Date.now() - t0))); say('policy answer ' + policy + ', after the grace time: notices', told('/runtime-notices').join(' ') || '-')
    inbox.push({ id: 'm1', from: 'a1', fromTitle: 'Colleague', body: 'MESSAGE-ONE for you', priority: false }); const answer = await (await api('/agenthub/messages', 'POST', JSON.stringify(inbox[0]))).json(); await sleep(9000); say('message while idle:', JSON.stringify(answer), '| taken from the hub', inbox.length === 0, '| on the screen', screen.includes('MESSAGE-ONE'), '| calls', calls().length)
    await turn('between'); await sleep(8000); say('after the next turn: taken from the hub', inbox.length === 0, '| on the screen', screen.includes('MESSAGE-ONE'), '| calls', calls().length)
    posts.length = 0; await setMode('policy=' + policy + '&SETUP=429', PROXY); await turn('again'); await sleep(5000); const limit = posts.filter(p => /exhaust|limit|notify/.test(p.path)); say('at the limit, reported:', limit.map(p => p.path + ' ' + p.body.slice(0, 160)).join(' ; ') || 'NOTHING')
  }
} catch (error) { say('FAILED', error.message); process.exitCode = 1 } finally { try { process.kill(-proc.pid, 'SIGTERM') } catch {} await sleep(1500); try { process.kill(-proc.pid, 'SIGKILL') } catch {} if (process.env.SHOW_LOG) process.stderr.write(log + '\n=====\n' + screen + '\n=====\n' + posts.map(p => p.path + ' ' + p.body.slice(0, 300)).join('\n')); fs.rmSync(tmp, { recursive: true, force: true }); process.exit() }
