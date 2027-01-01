// A stand-in hub around the built frontend. It plays the agent: takes what the composer types into the
// terminal socket, works, writes the answer into the conversation. Dictation goes to the real
// DictationController in the VoiceInputProof host.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
const { WebSocketServer } = createRequire(new URL('../../agent-runtime/session-agent/package.json', import.meta.url))('ws')
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' }

export async function startHub({ dist, agent = 'Claude', dictationMode = 'hub', dictationSources = dictationMode === 'off' ? [] : [dictationMode], dictation = 'http://127.0.0.1:8080', uiMode = 'terminal' }) {
  const hub = { sent: [], transcribed: 0, entries: [], permissions: [], decisions: [], secrets: [], interrupted: 0, decided: [], answer: 'Fertig.', workMs: 900, state: 'idle' }
  const session = { id: 's1', title: 'Release check', agent, phase: 'Running', status: 'Running', mode: 'Interactive', uiMode, accessRole: 'Owner', createdAt: new Date().toISOString(), repos: [] }
  const sockets = new Set()
  const frame = () => JSON.stringify({ type: 'agenthub', subtype: 'activity', state: hub.state, source: ['Cursor', 'OpenClaw'].includes(agent) ? 'output' : 'hooks', ready: true, ...(hub.state === 'waiting' ? { reason: 'approval' } : {}) })
  hub.set = state => { hub.state = state; for (const socket of sockets) socket.send(frame()) }
  hub.screen = text => { for (const socket of sockets) socket.send(text) }
  hub.reply = text => { hub.entries.push({ role: 'assistant', text, at: new Date().toISOString() }); hub.set('idle') }
  let login
  const signIn = async () => (await fetch(dictation + '/api/login')).headers.get('set-cookie')?.split(';')[0] || ''
  // Everything the page can ask for, by its address: a request never becomes a path.
  const files = new Map(fs.readdirSync(dist, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name)).map(file => ['/' + path.relative(dist, file), file]))
  const server = http.createServer(async (req, res) => {
    const url = req.url.split('?')[0], query = new URL(req.url, 'http://x').searchParams
    const json = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    const body = []; for await (const chunk of req) body.push(chunk)
    if (url === '/api/config') return json({ authority: '', dictationMode, dictationSources })
    if (url === '/api/dictation') {
      const cookie = await (login ||= signIn())
      const answer = await fetch(dictation + req.url, { method: 'POST', headers: { cookie, 'content-type': req.headers['content-type'] }, body: Buffer.concat(body) })
      hub.transcribed += 1
      res.writeHead(answer.status, { 'content-type': 'application/json' })
      return res.end(await answer.text())
    }
    if (url === '/api/sessions') return json([session])
    if (url === '/api/sessions/s1') return json(session)
    if (url === '/api/sessions/s1/permissions') return json(hub.permissions)
    if (url.startsWith('/api/sessions/s1/permissions/')) { hub.decided.push(JSON.parse(Buffer.concat(body)).decision); hub.permissions = []; hub.set('working'); return json({ decision: 'allow' }) }
    if (url === '/api/sessions/s1/conversation') {
      const offset = Math.max(0, Number(query.get('offset')))
      return json({ source: ['Cursor', 'OpenClaw'].includes(agent) ? 'scrollback' : 'native', conversationId: 'c1', entries: hub.entries.slice(offset), text: '', offset, nextOffset: hub.entries.length, length: hub.entries.length, running: true })
    }
    if (url === '/api/sessions/s1/decisions') return json(hub.decisions)
    if (url === '/api/secret-requests') return json(hub.secrets)
    if (url === '/api/secret-requests/history') return json(hub.secrets)
    if (url === '/api/needs-you') return json({ decisions: [], approvals: [] })
    if (url.startsWith('/api/')) return json(/\/(messages|files|accounts|credentials|projects|sessions|shared|order|allowed|decisions|secret-requests|secrets|history)$/.test(url) ? [] : {})
    const file = files.get(url) || files.get('/index.html')
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' }); fs.createReadStream(file).pipe(res)
  })
  new WebSocketServer({ server, handleProtocols: () => 'tty' }).on('connection', socket => {
    sockets.add(socket)
    let typed = ''
    socket.on('close', () => sockets.delete(socket)).on('message', data => {
      let message; try { message = JSON.parse(data) } catch { return }
      if (message.type === 'interrupt') { hub.interrupted += 1; hub.set('idle'); return uiMode === 'chat' && socket.send(JSON.stringify({ type: 'result' }) + '\n') }
      if (message.type === 'subscribe') return socket.send(frame())
      // Chat mode: the agent's own event stream instead of a terminal.
      if (message.type === 'chat') {
        const event = value => socket.send(JSON.stringify(value) + '\n')
        const says = (id, ...content) => event({ type: 'assistant', message: { id, content } })
        hub.sent.push(message.text)
        event({ type: 'agenthub', subtype: 'chat_delivered', clientTurnId: message.clientTurnId })
        event({ type: 'user', message: { content: [{ type: 'text', text: message.text }] } })
        return setTimeout(() => {
          says('m1', { type: 'text', text: 'NICHT VORLESEN' }, { type: 'tool_use', id: 't1', name: 'Bash', input: {} })
          event({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } })
          says('m2', { type: 'thinking', thinking: 'NICHT VORLESEN' }, { type: 'text', text: hub.answer })
          event({ type: 'result' })
        }, hub.workMs)
      }
      if (message.type !== 'input') return
      if (message.data === '\x1b' || message.data === '\x03') { hub.interrupted += 1; return hub.set('idle') }
      typed += message.data
      if (!typed.endsWith('\r')) return
      const text = typed.replace(/\x1b\[20[01]~/g, '').trim(); typed = ''
      if (!text) return
      hub.sent.push(text)
      hub.entries.push({ role: 'user', text, at: new Date().toISOString() })
      hub.set('working')
      hub.onMessage ? hub.onMessage(text) : setTimeout(() => {
        // What it says before a tool call must not be read as the answer.
        hub.entries.push({ role: 'assistant', text: 'NICHT VORLESEN: ich schaue nach.' }, { role: 'tool', text: 'npm test', tool: 'Bash' }, { role: 'result', text: 'ok' })
        hub.reply(hub.answer)
      }, hub.workMs)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return Object.assign(hub, { url: `http://127.0.0.1:${server.address().port}`, close: () => { for (const socket of sockets) socket.terminate(); server.closeAllConnections(); server.close() } })
}
