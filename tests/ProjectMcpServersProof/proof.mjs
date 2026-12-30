// The MCP servers of a project, end to end: a real hub, the secret it writes to a real API server, and the pinned
// Claude Code reading exactly that secret, with a stand-in for the model that records the tools it is offered.
// See README.md for how to run it.
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'

const { API, KUBECTL, NAMESPACE = 'agenthub-sessions', CLAUDE } = process.env
const TOOL = 'mcp__project-tickets__ticket_lookup'
const run = Date.now().toString(36)

function api(user, method, url, body) {
  const out = execFileSync('node', [API, user, method, url, ...(body ? [JSON.stringify(body)] : [])], { env: { ...process.env, MAX: '4000000' } }).toString()
  const text = out.slice(4).trim()
  return { status: Number(out.slice(0, 3)), body: /^[[{]/.test(text) ? JSON.parse(text) : text }
}
const ok = answer => { assert.ok(answer.status < 300, `${answer.status} ${JSON.stringify(answer.body).slice(0, 300)}`); return answer.body }
function config(id) {
  const secret = JSON.parse(execFileSync(KUBECTL, ['-n', NAMESPACE, 'get', 'secret', `mcp-${id}`, '-o', 'json'], { stdio: ["ignore", "pipe", "ignore"] }).toString())
  return JSON.parse(Buffer.from(Object.values(secret.data)[0], 'base64').toString())
}
// The hub answers before it has started the session.
async function started(id) {
  for (let i = 0; i < 100; i++) {
    try { return config(id) } catch { await new Promise(done => setTimeout(done, 200)) }
  }
  throw new Error('no MCP configuration was written for ' + id)
}
const names = id => Object.keys(config(id).mcpServers)
const said = line => console.log('ok  ' + line)

// The project's MCP server: one tool, over plain HTTP answers.
let called = 0
const mcp = http.createServer((request, response) => {
  let body = ''; request.on('data', c => { body += c })
  request.on('end', () => {
    if (request.method !== 'POST') return response.writeHead(405).end()
    const { id, method, params } = JSON.parse(body)
    if (id === undefined) return response.writeHead(202).end()
    const result = method === 'initialize'
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'tickets', version: '1' } }
      : method === 'tools/list' ? { tools: [{ name: 'ticket_lookup', description: 'Finds a ticket', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } }] }
      : method === 'tools/call' ? (called++, { content: [{ type: 'text', text: 'ticket 7: open' }] }) : {}
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
})
await new Promise(done => mcp.listen(0, '127.0.0.1', done))

/** Starts the CLI the way driver.js does (--mcp-config with the mounted file), lets the model call the tool once. */
async function agent(mcpConfig) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'project-mcp-'))
  fs.mkdirSync(home + '/work'); fs.writeFileSync(home + '/mcp.json', JSON.stringify(mcpConfig), { mode: 0o600 })
  const offered = new Set(), results = []
  let asked = false
  const model = http.createServer((request, response) => {
    let body = ''; request.on('data', c => { body += c })
    request.on('end', () => {
      let turn = {}; try { turn = JSON.parse(body) } catch { /* A probe without a body. */ }
      if (!turn.stream) return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant',
        model: 'm', content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }))
      for (const tool of turn.tools || []) offered.add(tool.name)
      for (const part of [(turn.messages || []).at(-1)?.content || []].flat()) if (part.type === 'tool_result') results.push(JSON.stringify(part.content))
      const use = !asked && (turn.tools || []).some(t => t.name === TOOL); asked ||= use
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      event('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', model: 'm', content: [], usage: { input_tokens: 1, output_tokens: 1 } } })
      event('content_block_start', { index: 0, content_block: use ? { type: 'tool_use', id: 'toolu_1', name: TOOL, input: {} } : { type: 'text', text: '' } })
      event('content_block_delta', { index: 0, delta: use ? { type: 'input_json_delta', partial_json: '{"id":"7"}' } : { type: 'text_delta', text: 'done' } })
      event('content_block_stop', { index: 0 }); event('message_delta', { delta: { stop_reason: use ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } })
      event('message_stop', {}); response.end()
    })
  })
  await new Promise(done => model.listen(0, '127.0.0.1', done))
  // Nothing of the session this may run in: its settings, hooks and credentials stay out.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|AGENTHUB|ANTHROPIC|OTEL)/.test(k)))
  const cli = spawn(CLAUDE, ['-p', 'look up ticket 7', '--dangerously-skip-permissions', '--mcp-config', home + '/mcp.json'], { cwd: home + '/work', stdio: 'ignore',
    env: { ...env, HOME: home, ENABLE_TOOL_SEARCH: 'false', ANTHROPIC_API_KEY: 'stand-in', ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.address().port}` } })
  const limit = setTimeout(() => cli.kill(), 60000)
  await new Promise(done => cli.on('exit', done)); clearTimeout(limit)
  model.close(); fs.rmSync(home, { recursive: true, force: true })
  return { offered: [...offered], results }
}

const made = { sessions: [], projects: [], servers: [] }
const session = async extra => { const s = ok(api('alice', 'POST', '/api/sessions', { title: 'proof', agent: 'Claude', authMode: 'ApiKey', mode: 'Interactive', ...extra })); made.sessions.push(s.id); await started(s.id); return s }
const newServer = (name, url) => { const s = ok(api('alice', 'POST', '/api/mcp-servers', { name, kind: 'raw', configJson: JSON.stringify({ type: 'http', url }) })); made.servers.push(s.id); return s }
try {
  console.log(execFileSync(CLAUDE, ['--version']).toString().trim())
  const tickets = newServer('project-tickets', `http://127.0.0.1:${mcp.address().port}/mcp`)
  const project = ok(api('alice', 'POST', '/api/projects', { name: `Proof ${run}`, color: null })); made.projects.push(project.id)
  const change = body => api('alice', 'PATCH', `/api/projects/${project.id}`, body)

  // A routine needs a stored sign-in; nothing here uses it.
  ok(api('alice', 'PUT', '/api/credentials', { anthropicApiKey: 'placeholder-not-a-key' }))
  const before = await session({ projectId: project.id })
  const routine = await session({ projectId: project.id, mode: 'Scheduled', schedule: '0 3 * * *', prompt: 'report' })
  assert.ok(!names(before.id).includes('project-tickets'))
  assert.deepEqual(ok(change({ mcpServerIds: [tickets.id] })).mcpServers.map(s => s.name), ['project-tickets'])
  assert.ok(!names(before.id).includes('project-tickets'))
  assert.ok(names(routine.id).includes('project-tickets'))
  said('a change leaves a running session alone and reaches the next run of a routine')

  const inside = await session({ projectId: project.id }), outside = await session({})
  assert.ok(names(inside.id).includes('project-tickets')); assert.ok(!names(outside.id).includes('project-tickets'))
  // The hub's own server points at the hub's address in the cluster, which nothing here answers.
  const only = id => ({ mcpServers: Object.fromEntries(Object.entries(config(id).mcpServers).filter(([name]) => name === 'project-tickets')) })
  const member = await agent(only(inside.id)), other = await agent(only(outside.id))
  assert.ok(member.offered.includes(TOOL), member.offered.join()); assert.equal(called, 1); assert.match(member.results.join(), /ticket 7: open/)
  assert.ok(other.offered.length > 0 && !other.offered.includes(TOOL))
  said('the pinned CLI offers the tool to the model and its call reaches the server; outside the project it does not')

  const mine = await session({ projectId: project.id, mcpConfigJson: '{"mcpServers":{"project-tickets":{"type":"http","url":"https://own.example.com/mcp"}}}' })
  assert.equal(config(mine.id).mcpServers['project-tickets'].url, 'https://own.example.com/mcp')
  said('a session’s own server of the same name wins')

  assert.ok(!JSON.stringify(ok(api('bob', 'GET', '/api/projects'))).includes(project.id))
  assert.equal(api('bob', 'PATCH', `/api/projects/${project.id}`, { mcpServerIds: [] }).status, 404)
  assert.equal(ok(api('alice', 'GET', '/api/projects')).find(p => p.id === project.id).mcpServers.length, 1)
  said('another signed-in user neither sees nor changes it')

  ok(api('alice', 'DELETE', `/api/mcp-servers/${tickets.id}`)); made.servers.length = 0
  assert.deepEqual(ok(api('alice', 'GET', `/api/sessions/${inside.id}`)).projectMcpProblems, [{ name: 'project-tickets', reason: 'deleted', own: false }])
  assert.equal(ok(api('alice', 'GET', '/api/projects')).find(p => p.id === project.id).mcpServers[0].problem, 'deleted')
  assert.ok(!names((await session({ projectId: project.id })).id).includes('project-tickets'))
  said('a deleted server is named in the session and the project, and does not stop a start')

  ok(change({ mcpServerIds: [] })); assert.ok(!names(routine.id).includes('project-tickets'))
  said('taking it out reaches the routine')
} finally {
  for (const id of made.sessions) api('alice', 'DELETE', `/api/sessions/${id}`)
  for (const id of made.projects) api('alice', 'DELETE', `/api/projects/${id}`)
  for (const id of made.servers) api('alice', 'DELETE', `/api/mcp-servers/${id}`)
  mcp.close()
}
