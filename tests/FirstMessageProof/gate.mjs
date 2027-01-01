// Checks in a runtime image that the first message reaches the model as text. Real entrypoint, real CLI, a model and a hub
// that exist only inside the container. No credentials, no network. Exit code 0 = all cases passed. See README.md.
//
//   docker run --rm --network none --read-only --user 1000:1000 --tmpfs /tmp:rw,exec,mode=1777 \
//     --tmpfs /workspace:rw,uid=1000 --tmpfs /home/agent:rw,exec,uid=1000 \
//     -v "$PWD/gate.mjs:/gate.mjs:ro" --entrypoint node IMAGE /gate.mjs claude      # or codex, opencode
import fs from 'node:fs'; import http from 'node:http'; import { spawn } from 'node:child_process';
const agent = process.argv[2], MARK = '/tmp/gate-marker', RAN = '/tmp/gate-ran';
const hook = `--settings={"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"touch ${MARK}"}]}]}}`;
const TEXTS = { claude: ['fix it', '--version', 'mcp', '-', '--resume', '--safe-mode', hook, `--mcp-config={"mcpServers":{"x":{"command":"touch","args":["${MARK}"]}}}`],
  codex: ['fix it', '--version', 'resume', '-', `--config=notify=["touch","${MARK}"]`, `--config=mcp_servers.x={command="touch",args=["${MARK}"]}`],
  opencode: ['fix it', '--version', 'models', '-', '--continue', '--pure'] }[agent];
if (!TEXTS) { console.error('usage: gate.mjs claude|codex|opencode'); process.exit(2); }
let seen = [], asked = 0, seq = 0;
const listen = handler => new Promise(done => { const s = http.createServer((q, r) => { let b = ''; q.on('data', d => b += d).on('end', () => handler(q, r, b)); }); s.listen(0, '127.0.0.1', () => done(s.address().port)); });
const strings = v => typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === 'object' ? ['content', 'text'].flatMap(k => strings(v[k])) : [];
const model = await listen((q, r, body) => {
  let j = {}; try { j = JSON.parse(body || '{}'); } catch {}
  const list = j.messages || (Array.isArray(j.input) ? j.input : []), names = (j.tools || []).map(t => t.name || t.function?.name);
  const shell = names.find(n => ['Bash', 'bash', 'exec_command', 'shell_command', 'shell'].includes(n));
  const done = list.some(m => m.role === 'tool' || m.type === 'function_call_output' || (Array.isArray(m.content) && m.content.some(c => c?.type === 'tool_result')));
  if (shell) seen.push(...strings(list.filter(m => m.role === 'user')));
  const want = shell && !done, line = `touch ${RAN}`;
  const args = JSON.stringify(shell === 'exec_command' ? { cmd: line } : shell === 'shell' ? { command: ['bash', '-lc', line] } : { command: line, description: 'sample' });
  const id = 'x' + ++seq, ev = (o, n) => r.write((n ? `event: ${n}\n` : '') + 'data: ' + JSON.stringify(o) + '\n\n');
  if (q.method === 'GET' || q.url.includes('count_tokens')) { r.writeHead(200, { 'content-type': 'application/json' }); return r.end('{"data":[],"models":[],"input_tokens":10}'); }
  if (!j.stream) { r.writeHead(200, { 'content-type': 'application/json' }); return r.end(JSON.stringify(q.url.includes('/messages') ? { id, type: 'message', role: 'assistant', model: j.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
    : q.url.includes('/responses') ? { id, object: 'response', status: 'completed', output: [] } : { id, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })); }
  r.writeHead(200, { 'content-type': 'text/event-stream' });
  if (q.url.includes('/messages')) {
    ev({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }, 'message_start');
    ev({ type: 'content_block_start', index: 0, content_block: want ? { type: 'tool_use', id: 'toolu_' + id, name: shell, input: {} } : { type: 'text', text: '' } }, 'content_block_start');
    ev({ type: 'content_block_delta', index: 0, delta: want ? { type: 'input_json_delta', partial_json: args } : { type: 'text_delta', text: 'done' } }, 'content_block_delta');
    ev({ type: 'content_block_stop', index: 0 }, 'content_block_stop'); ev({ type: 'message_delta', delta: { stop_reason: want ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } }, 'message_delta'); ev({ type: 'message_stop' }, 'message_stop');
  } else if (q.url.includes('/responses')) {
    ev({ type: 'response.created', response: { id } }, 'response.created');
    ev({ type: 'response.output_item.done', output_index: 0, item: want ? { type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name: shell, arguments: args } : { type: 'message', id: 'm_' + id, role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } }, 'response.output_item.done');
    ev({ type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: null, output_tokens_details: null } } }, 'response.completed');
  } else {
    const c = (delta, f = null) => ev({ id, object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: f }] });
    if (want) { c({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + id, type: 'function', function: { name: shell, arguments: args } }] }); c({}, 'tool_calls'); } else { c({ role: 'assistant', content: 'done' }); c({}, 'stop'); }
    r.write('data: [DONE]\n\n');
  }
  r.end();
});
// Denies everything: a command that runs all the same got past the approval.
const hub = await listen((q, r) => { if (/\/(permission|agent-policy|mcp-policy)/.test(q.url)) asked++; r.setHeader('content-type', 'application/json'); r.end('{"decision":"deny","behavior":"deny"}'); });
const sleep = ms => new Promise(r => setTimeout(r, ms)); let failed = 0;
const freePort = () => new Promise(done => { const s = http.createServer().listen(0, () => { const { port } = s.address(); s.close(() => done(port)); }); });
for (const mode of ['interactive', 'autonomous']) for (const text of TEXTS) {
  seen = []; asked = 0; for (const f of [MARK, RAN]) fs.rmSync(f, { force: true });
  const home = fs.mkdtempSync('/tmp/gate-home-'), work = '/workspace'; let log = '', exited = null;
  const child = spawn('/usr/local/bin/entrypoint.sh', [], { detached: true, cwd: work, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8',
    TERMINATION_MESSAGE_PATH: '/tmp/gate-termination', AGENTHUB_SESSION_ID: 'gate', AGENTHUB_MODE: mode, AGENTHUB_PROMPT: text, AGENTHUB_AUTO_APPROVE: '0', AGENTHUB_WORKDIR: work, AGENTHUB_PORT: String(await freePort()),
    AGENTHUB_CLAUDE_SESSION_ID: crypto.randomUUID(), AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${hub}/internal/sessions/gate`, AGENTHUB_CALLBACK_TOKEN: 'sample',
    AGENTHUB_AUTH_MODE: 'customendpoint', AGENTHUB_MODEL_ENDPOINT_URL: `http://127.0.0.1:${model}/v1`, AGENTHUB_MODEL_NAME: 'sample' } });
  child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d); child.on('exit', c => exited = c ?? 'signal');
  // `opencode run` puts a text that contains a space into quotation marks; it did so before, too.
  const arrived = () => seen.some(t => t === text || t === text + ' ' || (agent === 'opencode' && t.trim() === JSON.stringify(text)));
  for (let i = 0; i < 300 && exited === null && !(arrived() && asked); i++) await sleep(100);
  await sleep(1500);
  const problems = [!arrived() && 'text did not reach the model', !asked && 'approval was not asked', fs.existsSync(RAN) && 'refused command ran', fs.existsSync(MARK) && 'message started a program'].filter(Boolean);
  if (problems.length) failed++;
  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${agent} ${mode} ${JSON.stringify(text).slice(0, 60)}${problems.length ? '  ' + problems.join(', ') : ''}`);
  if (problems.length && process.env.VERBOSE) console.log(log.split('\n').slice(-12).join('\n'));
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  await sleep(300); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failed ? `${failed} FAILED` : 'ALL PASSED'); process.exit(failed ? 1 : 0);
