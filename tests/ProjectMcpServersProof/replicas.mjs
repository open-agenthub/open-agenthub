// Two hub processes on one database and one cluster: a routine is moved into a project through the first while the
// second deletes that project. Whichever comes first, no run of the routine may keep the project's MCP server.
// See README.md for how to run it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

const { KUBECTL, NAMESPACE = 'agenthub-sessions', TOKEN, ROUNDS = '40' } = process.env
const [first, second] = process.env.HUBS.split(',')
const run = Date.now().toString(36)

async function call(hub, method, path, body) {
  const response = await fetch(hub + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body) })
  const text = await response.text()
  return { status: response.status, body: /^[[{]/.test(text) ? JSON.parse(text) : text }
}
async function ok(...request) {
  const answer = await call(...request)
  assert.ok(answer.status < 300, `${request[1]} ${request[2]}: ${answer.status} ${JSON.stringify(answer.body).slice(0, 300)}`)
  return answer.body
}
function servers(id) {
  const secret = JSON.parse(execFileSync(KUBECTL, ['-n', NAMESPACE, 'get', 'secret', `mcp-${id}`, '-o', 'json'], { stdio: ['ignore', 'pipe', 'ignore'] }))
  return Object.keys(JSON.parse(Buffer.from(Object.values(secret.data)[0], 'base64')).mcpServers)
}
const pause = time => new Promise(done => setTimeout(done, time))

const name = `replicas-${run}`
const server = await ok(first, 'POST', '/api/mcp-servers', { name, kind: 'raw', configJson: '{"type":"http","url":"https://mcp.example.com"}' })
const routine = await ok(first, 'POST', '/api/sessions', { title: name, agent: 'Claude', authMode: 'ApiKey', mode: 'Scheduled', schedule: '0 3 * * *', prompt: 'report' })
const outcomes = { 'moved, then deleted': 0, 'move refused': 0 }
try {
  // The hub answers before it has written the routine's configuration.
  for (let i = 0; ; i++) { try { servers(routine.id); break } catch (e) { if (i > 100) throw e; await pause(200) } }
  for (let round = 0; round < Number(ROUNDS); round++) {
    const project = await ok(second, 'POST', '/api/projects', { name: `${name}-${round}`, color: null, mcpServerIds: [server.id] })
    // The move looks up more before it stores anything, so the deletion mostly has to start later to meet it.
    const offset = (round % 10 - 1) * 12
    const [move, removal] = await Promise.all([
      pause(Math.max(0, -offset)).then(() => call(first, 'POST', `/api/session-organization/${routine.id}/project`, { projectId: project.id, confirm: true })),
      pause(Math.max(0, offset)).then(() => call(second, 'DELETE', `/api/projects/${project.id}`))
    ])
    // Refused while it is being deleted, or not found once it is gone.
    assert.ok(move.status < 300 || move.status === 409 || move.status === 404 || move.status === 400, `move: ${move.status} ${JSON.stringify(move.body)}`)
    assert.equal(removal.status, 204, `delete: ${removal.status} ${JSON.stringify(removal.body)}`)
    outcomes[move.status < 300 ? 'moved, then deleted' : 'move refused']++
    assert.equal((await ok(first, 'GET', `/api/sessions/${routine.id}`)).projectId ?? null, null, `round ${round}: still in the deleted project`)
    assert.ok(!servers(routine.id).includes(name), `round ${round}: the routine kept the server of a deleted project`)
  }
  assert.ok(Object.values(outcomes).every(count => count > 0), 'both orders have to occur: ' + JSON.stringify(outcomes))
  console.log('ok ', ROUNDS, 'rounds', outcomes)
} finally {
  await call(first, 'DELETE', `/api/sessions/${routine.id}`)
  await call(first, 'DELETE', `/api/mcp-servers/${server.id}`)
  for (const project of await ok(first, 'GET', '/api/projects')) if (project.name.startsWith(name)) await call(first, 'DELETE', `/api/projects/${project.id}`)
}
