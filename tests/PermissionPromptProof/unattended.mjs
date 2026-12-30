import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { startSession } from './pod.mjs'

const { WebSocket } = createRequire(import.meta.url)('/opt/session-agent/node_modules/ws')
const home = process.env.RIG_HOME
assert.ok(home)
const session = await startSession({ runtime: home + '/rt-branch', dist: home + '/runs/unattended/tmp', scenario: 'unattended',
  dir: home + '/runs/unattended', input: { command: 'echo TEST', description: 'Test' } })
const { waits, toolResults } = session.log
async function twice(open) {
  for (let i = 0; i < 600 && waits.filter(w => w.open === open).length < 2; i++) await sleep(250)
  assert.ok(waits.filter(w => w.open === open).length >= 2)
}
try {
  await twice(true)
  assert.equal(toolResults.length, 0)
  const socket = new WebSocket('ws://127.0.0.1:' + session.agentPort + '/', 'tty')
  await once(socket, 'open')
  socket.send(JSON.stringify({ type: 'input', data: '\x1b' }))
  await twice(false)
  socket.close()
  assert.match(waits[0].waitId, /^[0-9a-f-]{36}$/)
  for (const wait of waits) assert.deepEqual(wait, { waitId: waits[0].waitId, open: wait.open })
  assert.equal(waits.at(-1).open, false)
  console.log('Unattended approval recovered after losing the first open and close')
} finally { await session.close() }
