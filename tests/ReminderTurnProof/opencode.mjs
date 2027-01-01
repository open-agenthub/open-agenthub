// What the real OpenCode reports when a message arrives while a turn is running (#1121). Its own server takes the
// prompts as it takes them from the TUI, the runtime's plugin reports to a stand-in hub, the model is a stand-in.
//
//   OPENCODE_BIN=<opencode> node opencode.mjs busytool|busyanswer|busytwo
//
// Start a memory guard first, and copy agent-runtime/opencode/installer.npmrc to etc/npmrc beside the binary: without
// it the CLI can grow to many GB (docs/agent-runtime-updates.md).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const scenario = process.argv[2] || 'busyanswer'
const runtime = process.env.RUNTIME_SOURCE || path.resolve(import.meta.dirname, '..', '..', 'agent-runtime')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const started = Date.now()
const log = (...parts) => console.log(((Date.now() - started) / 1000).toFixed(1).padStart(6), ...parts.map(part => JSON.stringify(part)))
const home = fs.mkdtempSync(path.join(process.env.PROOF_TMP || os.tmpdir(), 'reminder-opencode-'))
const dir = (...names) => { const made = path.join(home, ...names); fs.mkdirSync(made, { recursive: true }); return made }
const work = dir('work'), managed = dir('managed'), config = dir('.config', 'opencode'), tmp = dir('tmp')
dir('.opencode'); dir('.local', 'share')
let release, held = false
const server = http.createServer(async (request, response) => {
  const parts = []; for await (const part of request) parts.push(part)
  const raw = Buffer.concat(parts).toString()
  if (!request.url.startsWith('/v1/')) {
    if (/notify|turn/.test(request.url)) log('hub', request.url, raw)
    response.setHeader('content-type', 'application/json')
    return response.end(request.url.includes('policy') ? '{"decision":"allow"}' : '{}')
  }
  const body = JSON.parse(raw)
  const from = body.messages.findLastIndex(message => message.role === 'assistant' && !message.tool_calls)
  const fresh = JSON.stringify(body.messages.slice(from + 1).filter(message => message.role !== 'system'))
  const title = !body.tools?.length, tool = fresh.includes('"role":"tool"'), person = fresh.includes('PERSON')
  if (!title && !held && (scenario === 'busytool' || tool)) { held = true; await new Promise(resolve => { release = resolve }) }
  const text = title ? 'Title' : person ? 'ANSWER TO THE PERSON' : tool ? 'THE REAL ANSWER' : null
  if (!title) log('model', { person, tool }, text || 'bash')
  if (!body.stream) { response.setHeader('content-type', 'application/json'); return response.end(JSON.stringify({ id: 't', choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] })) }
  response.setHeader('content-type', 'text/event-stream')
  const send = choice => response.write('data: ' + JSON.stringify({ id: 'p', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, ...choice }] }) + '\n\n')
  send({ delta: text ? { role: 'assistant', content: text } : { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + Date.now(), type: 'function', function: { name: 'bash', arguments: '{"command":"touch made-by-agent","description":"Create a file"}' } }] }, finish_reason: null })
  send({ delta: {}, finish_reason: text ? 'stop' : 'tool_calls' })
  response.end('data: [DONE]\n\n')
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port, hub = 'http://127.0.0.1:' + port
fs.writeFileSync(path.join(managed, 'opencode.json'), JSON.stringify({ plugin: ['file://' + path.join(runtime, 'opencode', 'policy-plugin.mjs')] }))
fs.writeFileSync(path.join(config, 'opencode.json'), JSON.stringify({ model: 'proof/m1', autoupdate: false, share: 'disabled', permission: 'allow',
  provider: { proof: { npm: '@ai-sdk/openai-compatible', name: 'Proof', options: { baseURL: hub + '/v1', apiKey: 'synthetic' }, models: { m1: { name: 'Proof', tool_call: true } } } } }))
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|AGENTHUB|ANTHROPIC|OPENCODE_(?!BIN))/.test(name)))
const output = fs.openSync(path.join(home, 'log'), 'a'), api = 'http://127.0.0.1:' + (port + 1)
const cli = spawn(process.env.OPENCODE_BIN || 'opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(port + 1)], { cwd: work, detached: true, stdio: ['ignore', output, output],
  env: { ...inherited, HOME: home, TMPDIR: tmp, npm_config_offline: 'true', AGENTHUB_MODE: 'interactive', AGENTHUB_PORT: String(port), AGENTHUB_CALLBACK_URL: hub, AGENTHUB_CALLBACK_TOKEN: 'proof', AGENTHUB_MCP_CONFIG: '',
    OPENCODE_TEST_MANAGED_CONFIG_DIR: managed, OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_SHARE: '1' } })
const call = async (route, body) => {
  const response = await fetch(api + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) })
  return response.status === 204 ? null : response.json()
}
const say = (id, text) => { log('prompt', text); return call(`/session/${id}/prompt_async`, { parts: [{ type: 'text', text }] }) }
try {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(api + '/global/health', { signal: AbortSignal.timeout(1000) })).ok) break } catch {} await wait(250) }
  const { id } = await call('/session', {})
  await say(id, 'please do the work')
  for (let i = 0; i < 200 && !held; i++) await wait(100)
  if (!held) throw new Error('the model was not asked')
  await say(id, 'PERSON has a question')
  if (scenario === 'busytwo') await say(id, 'PERSON asks again')
  await wait(1500)
  release()
  await wait(5000)
} catch (error) {
  console.log(String(error), fs.readFileSync(path.join(home, 'log'), 'utf8').slice(-600))
  process.exitCode = 1
} finally {
  try { process.kill(-cli.pid, 'SIGKILL') } catch {}
  server.closeAllConnections(); server.close()
}
