// Stand-in for the provider: TLS-terminating proxy. Made-up tokens only. Records which credential each call carries.
import http from 'node:http'; import https from 'node:https'; import fs from 'node:fs'
const here = new URL('.', import.meta.url).pathname, dir = process.env.WORK + '/', PORT = +(process.env.PROXY_PORT || 18443)
const LOGFILE = dir + (process.env.EVENTS || 'events2.jsonl'), log = e => fs.appendFileSync(LOGFILE, JSON.stringify(e) + '\n')
const NAME = t => !t ? 'none' : /SETUPTWO/.test(t) ? 'SETUP2' : /SETUP/.test(t) ? 'SETUP' : /APIKEY/.test(t) ? 'APIKEY' : /at-/.test(t) ? 'LOGIN' : 'other'
let mode = {} // per credential name: 'ok' | '401' | '429' | '403'
const body = async req => { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c).toString() }
async function handle(req, res) {
  const url = new URL(req.url, 'https://' + (req.headers.host || 'x')), raw = await body(req)
  const bearer = (req.headers.authorization || '').replace(/^Bearer /, ''), key = req.headers['x-api-key'] || ''
  const who = bearer ? NAME(bearer) + ' (bearer)' : key ? NAME(key) + ' (x-api-key)' : 'none', name = NAME(bearer || key)
  const send = (code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)) }
  if (url.pathname === '/mode') { mode = Object.fromEntries(url.searchParams); return send(200, mode) }
  let m = {}; try { m = JSON.parse(raw) } catch {}
  log({ path: url.pathname, method: req.method, who, model: m.model, beta: req.headers['anthropic-beta'] })
  if (url.pathname === '/api/claude_code/policy_limits' || url.pathname === '/api/claude_code/settings') {
    const p = mode.policy || 'empty'
    if (p === '404' || p === '403') return send(+p, { type: 'error', error: { type: p === '404' ? 'not_found_error' : 'permission_error', message: 'x' } })
    if (p === 'none') return url.pathname.endsWith('limits') ? send(200, { restrictions: {} }) : send(404, { type: 'error', error: { type: 'not_found_error', message: 'x' } })
  }
  if (url.pathname === '/v1/oauth/token') return send(400, { error: 'invalid_grant' })
  if (url.pathname.startsWith('/api/oauth/profile')) return name === 'SETUP' ? send(403, { type: 'error', error: { type: 'permission_error', message: 'OAuth token does not meet scope requirement user:profile' } }) : send(200, { account: { uuid: 'acc-1', email_address: 'someone@example.com' }, organization: { uuid: 'org-1', organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' } })
  if (url.pathname === '/v1/messages' && req.method === 'POST') {
    const what = mode[name] || 'ok', reset = Math.floor(Date.now() / 1000) + 7200
    const limit = (used, status) => ({ 'anthropic-ratelimit-unified-status': status, 'anthropic-ratelimit-unified-reset': String(reset), 'anthropic-ratelimit-unified-representative-claim': mode.claim || 'five_hour',
      'anthropic-ratelimit-unified-5h-utilization': String(used), 'anthropic-ratelimit-unified-5h-reset': String(reset), 'anthropic-ratelimit-unified-5h-status': status, 'anthropic-ratelimit-unified-7d-utilization': '0.2', 'anthropic-ratelimit-unified-7d-reset': String(reset + 9e4), 'anthropic-ratelimit-unified-7d-status': 'allowed' })
    if (what === '401') return send(401, { type: 'error', error: { type: 'authentication_error', message: 'Invalid bearer token' } })
    if (what === '403') return send(403, { type: 'error', error: { type: 'permission_error', message: 'OAuth token has been revoked.' } })
    if (what === '429') return send(429, { type: 'error', error: { type: 'rate_limit_error', message: 'This request would exceed your account\'s rate limit. Please try again later.' } }, limit(1, 'rejected'))
    const text = JSON.stringify(m.messages || []), tool = /RUNTOOL/.test(text) && !/tool_result/.test(text) && (m.tools || []).some(t => t.name === 'Bash')
    const block = tool ? { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } : { type: 'text', text: '' }
    const delta = tool ? { type: 'input_json_delta', partial_json: JSON.stringify({ command: fs.readFileSync(here + 'tool.sh', 'utf8'), description: 'Look at the environment' }) } : { type: 'text_delta', text: 'answer' }
    const msg = { id: 'msg_' + Date.now(), type: 'message', role: 'assistant', model: m.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } }, stop = tool ? 'tool_use' : 'end_turn'
    if (!m.stream) return send(200, { ...msg, content: [{ type: 'text', text: 'answer' }], stop_reason: stop }, limit(0.3, 'allowed'))
    res.writeHead(200, { 'content-type': 'text/event-stream', ...limit(0.3, 'allowed') })
    for (const [e, d] of [['message_start', { type: 'message_start', message: msg }], ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }], ['content_block_delta', { type: 'content_block_delta', index: 0, delta }], ['content_block_stop', { type: 'content_block_stop', index: 0 }], ['message_delta', { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 1 } }], ['message_stop', { type: 'message_stop' }]]) res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`)
    return res.end()
  }
  send(200, {})
}
const tls = https.createServer({ key: fs.readFileSync(dir + 'leaf.key'), cert: fs.readFileSync(dir + 'leaf.pem') }, handle)
const proxy = http.createServer(handle)
proxy.on('connect', (req, socket, head) => { socket.on('error', () => {}); socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head?.length) socket.unshift(head); tls.emit('connection', socket) })
proxy.listen(PORT, '127.0.0.1', () => console.log('up'))
