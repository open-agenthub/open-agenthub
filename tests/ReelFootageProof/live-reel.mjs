// Clip A's agent: the real session runtime (common/server.js + the Claude driver) and the real
// pinned Claude Code CLI for one rig session, against a local test model on 127.0.0.1. Nothing
// reaches a provider: what the "agent" writes is scripted below, so the clip labels every reply
// "DEMO". The question is real CLI execution: the CLI loads decision_request through ToolSearch and
// calls the in-pod agenthub_sessions MCP server, which posts to the real backend; the answer
// clicked in Home comes back to the CLI as the tool result.
// usage: CLI_BIN=<dir with the pinned claude> node live-reel.mjs <sessionId>   (after rig.sh)
import http from 'node:http'; import { spawn, execFileSync } from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto'
const R = process.env.HOME + '/rig/run', SA = R + '/sa/agent-runtime', HERE = path.dirname(new URL(import.meta.url).pathname), id = process.argv[2]
const MODEL_PORT = 17100
const pod = JSON.parse(execFileSync(process.env.HOME + '/k8s/kubectl', ['-n', 'agenthub-sessions', 'get', 'pod', 'session-' + id, '-o', 'json'], { encoding: 'utf8' }))
const podEnv = Object.fromEntries(pod.spec.containers.find(c => c.name === 'agent').env.filter(e => e.value != null).map(e => [e.name, e.value]))
const out = R + '/run-' + id, WORK = out + '/work/status-update'; fs.mkdirSync(out, { recursive: true })
const log = m => fs.appendFileSync(out + '/model.log', new Date().toISOString() + ' ' + m + '\n')
const sse = (res, blocks, stop) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const ev = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
  ev('message_start', { message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, usage: { input_tokens: 1200, output_tokens: 1 } } })
  blocks.forEach((b, i) => {
    if (b.text != null) { ev('content_block_start', { index: i, content_block: { type: 'text', text: '' } }); ev('content_block_delta', { index: i, delta: { type: 'text_delta', text: b.text } }) }
    else { ev('content_block_start', { index: i, content_block: { type: 'tool_use', id: (b.id || 'toolu') + '_' + crypto.randomUUID().replace(/-/g, ''), name: b.tool, input: {} } }); ev('content_block_delta', { index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } }) }
    ev('content_block_stop', { index: i })
  })
  ev('message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: 240 } }); ev('message_stop', {}); res.end()
}
// One rule per conversation state, decided from the messages alone: Claude's suggestion-mode
// requests add user turns, so counting turns picked the wrong step (#686).
const QUESTION = { question: 'Who is the status update for?', options: ['The whole team', 'Only the leads'], allowText: true,
  context: 'I will keep it to five bullet points either way.', waitMinutes: 10 }
function reply(msgs, tools) {
  const blocks = msgs.flatMap(m => Array.isArray(m.content) ? m.content : [])
  const result = id => blocks.find(b => b.type === 'tool_result' && String(b.tool_use_id).startsWith(id))
  const answer = result('toolu_decision')
  // The release's skill-reminder Stop hook asks once, after real work, whether to save a skill.
  const last = JSON.stringify(msgs.at(-1)?.content || '')
  if (last.includes('Stop hook')) return { blocks: [{ text: 'Nothing reusable here to save as a skill.' }], stop: 'end_turn' }
  // Clip C: a collaborator's follow-up continues the same work.
  const lastBlocks = Array.isArray(msgs.at(-1)?.content) ? msgs.at(-1).content : [{ type: 'text', text: String(msgs.at(-1)?.content || '') }]
  if (lastBlocks.some(b => b.type === 'tool_result' && String(b.tool_use_id).startsWith('toolu_edit')))
    return { blocks: [{ text: 'Added. **status-update.md** now has six points; the new one:\n\n- Office move: Friday, desks packed by Thursday evening' }], stop: 'end_turn' }
  if (lastBlocks.some(b => b.type === 'text' && /office move/i.test(b.text)))
    return { blocks: [{ text: 'Adding the office move to the update.' }, { tool: 'Write', id: 'toolu_edit', input: { file_path: WORK + '/status-update.md', content: '# Weekly status — for the whole team\n\n- Website relaunch: design signed off, build starts Monday\n- Support backlog down from 41 to 18 tickets\n- Hiring: two interviews this week\n- Risk: the payment provider switch slips one week\n- Next: release notes on Thursday\n- Office move: Friday, desks packed by Thursday evening\n' } }], stop: 'tool_use' }
  if (result('toolu_write')) return { blocks: [{ text: 'Done. **status-update.md** is ready for the whole team:\n\n- Website relaunch: design signed off, build starts Monday\n- Support backlog down from 41 to 18 tickets\n- Hiring: two interviews this week\n- Risk: the payment provider switch slips one week\n- Next: release notes on Thursday' }], stop: 'end_turn' }
  if (answer) {
    const who = /leads/i.test(JSON.stringify(answer.content)) ? 'the leads' : 'the whole team'
    return { blocks: [{ text: `Thanks — writing it for ${who}.` }, { tool: 'Write', id: 'toolu_write', input: { file_path: WORK + '/status-update.md', content: `# Weekly status — for ${who}\n\n- Website relaunch: design signed off, build starts Monday\n- Support backlog down from 41 to 18 tickets\n- Hiring: two interviews this week\n- Risk: the payment provider switch slips one week\n- Next: release notes on Thursday\n` } }], stop: 'tool_use' }
  }
  if (tools.includes('mcp__agenthub_sessions__decision_request'))
    return { blocks: [{ tool: 'mcp__agenthub_sessions__decision_request', id: 'toolu_decision', input: QUESTION }], stop: 'tool_use' }
  // Claude Code defers MCP tools: the model only sees ToolSearch until it loads the tool.
  return { blocks: [{ text: 'I have your notes. One question before I write it.' }, { tool: 'ToolSearch', id: 'toolu_search', input: { query: 'select:mcp__agenthub_sessions__decision_request', max_results: 1 } }], stop: 'tool_use' }
}
http.createServer((req, res) => {
  let body = ''; req.on('data', c => body += c); req.on('end', () => {
    let j = {}; try { j = JSON.parse(body) } catch {}
    if (req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"input_tokens":10}') }
    if (!req.url.startsWith('/v1/messages')) { res.writeHead(404); return res.end() }
    if (!j.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'Fix flaky checkout tests' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })) }
    // Pick the step by the number of tool results so far in the conversation of the main loop.
    const msgs = j.messages || []
    const last = msgs[msgs.length - 1]; const lastText = JSON.stringify(last?.content || '')
    const results = msgs.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(b => b.type === 'tool_result').length
    const userTurns = msgs.filter(m => m.role === 'user' && !(Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result'))).length
    const isMain = (j.tools || []).some(t => t.name === 'Bash')
    log(`req main=${isMain} results=${results} userTurns=${userTurns} last=${lastText.slice(0, 120)}`)
    if (!isMain) return sse(res, [{ text: 'ok' }], 'end_turn')
    const step = reply(msgs, (j.tools || []).map(t => t.name))
    // A real model takes a moment; without one, "Working…" never shows long enough to read.
    setTimeout(() => sse(res, step.blocks, step.stop), Number(process.env.MODEL_DELAY_MS || 2500))
  })
}).listen(MODEL_PORT, '127.0.0.1')
const home = out + '/home'; fs.mkdirSync(home + '/.claude', { recursive: true }); fs.mkdirSync(WORK, { recursive: true })
const key = 'sk-ant-api03-' + 'x'.repeat(80)
fs.writeFileSync(home + '/.claude.json', JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] }, projects: { [WORK]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }))
let settings = execFileSync('bash', [SA + '/claude/hooks/mcp-policy-hook.sh', '--settings'], { env: { ...process.env, AGENTHUB_RUNTIME: SA + '/claude/hooks' }, encoding: 'utf8' }).replaceAll('/opt/session-agent/', SA + '/')
fs.writeFileSync(home + '/.claude/settings.json', settings)
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|AGENTHUB|ANTHROPIC|OPENAI|CODEX|OPENCODE|CURSOR|OPENCLAW)/.test(k)))
const pick = k => podEnv[k]
// The in-pod MCP server the pod's own config would start, pointed at the rig backend.
const mcp = out + '/mcp.json'
fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { agenthub_sessions: { command: process.execPath, args: [SA + '/sessions/server.mjs'],
  env: { AGENTHUB_CALLBACK_URL: podEnv.AGENTHUB_CALLBACK_URL, AGENTHUB_CALLBACK_TOKEN: podEnv.AGENTHUB_CALLBACK_TOKEN, AGENTHUB_SESSION_ID: id, RUNTIME: SA } } } }))
const env = { ...base, PATH: (process.env.CLI_BIN ? process.env.CLI_BIN + ':' : '') + process.env.PATH, AGENTHUB_MCP_CONFIG: mcp, HOME: home, TERM: 'xterm-256color', COLORTERM: 'truecolor', ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + MODEL_PORT,
  AGENTHUB_DRIVER: SA + '/claude/driver.js', AGENTHUB_PORT: '7699', AGENTHUB_MODE: 'interactive', AGENTHUB_UI_MODE: podEnv.AGENTHUB_UI_MODE || 'terminal', AGENTHUB_WORKDIR: WORK, AGENTHUB_WORKSPACE_ROOT: out + '/work',
  AGENTHUB_STATE_RESTORED: '0', AGENTHUB_RESUME: '0', AGENTHUB_SKILLS_SYNC_SECONDS: '0', AGENTHUB_FILE_ROOT: out + '/work/.agenthub/files', AGENTHUB_AUTO_APPROVE: podEnv.AGENTHUB_AUTO_APPROVE || '0' }
for (const k of ['AGENTHUB_SESSION_ID', 'AGENTHUB_CLAUDE_SESSION_ID', 'AGENTHUB_NATIVE_SESSION_ID', 'AGENTHUB_CALLBACK_URL', 'AGENTHUB_CALLBACK_TOKEN', 'AGENTHUB_STATE_PUT_URL', 'AGENTHUB_SCROLLBACK_PUT_URL', 'AGENTHUB_TRANSCRIPT_PUT_URL', 'AGENTHUB_PROMPT', 'AGENTHUB_INITIAL_PROMPT', 'AGENTHUB_AGENT', 'AGENTHUB_AUTH_MODE', 'AGENTHUB_LIMIT_THRESHOLD', 'AGENTHUB_STALLED_TURN_NOTICE_MINUTES', 'AGENTHUB_STALLED_TURN_INTERRUPT_MINUTES', ...Object.keys(podEnv).filter(k => /^OTEL_|^CLAUDE_CODE_ENABLE_TELEMETRY/.test(k))]) if (pick(k)) env[k] = pick(k)
fs.writeFileSync(out + '/env-keys.txt', Object.keys(podEnv).join('\n'))
const child = spawn(process.execPath, [SA + '/common/server.js'], { cwd: WORK, env, stdio: ['ignore', 'pipe', 'pipe'] })
child.stdout.on('data', d => fs.appendFileSync(out + '/agent.log', d)); child.stderr.on('data', d => fs.appendFileSync(out + '/agent.log', d))
child.on('exit', c => { console.log('server.js exited', c); process.exit(0) })
console.log('agent pid', child.pid, out)
