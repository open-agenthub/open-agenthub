// A routine whose page asks for a code, end to end (#975). See README.md.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { launchBrowser } from '../../browser-runtime/test/launch-browser.mjs';
import { BrowserSupervisor } from '../../browser-runtime/supervisor.mjs';

const { HUB, CLAUDE = 'claude', MODULES } = process.env;
const source = path.resolve(import.meta.dirname, '../../agent-runtime');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-blocked-proof-'));
const sleep = ms => new Promise(done => setTimeout(done, ms));
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${detail}`); };
const listen = async handler => {
  const server = http.createServer((request, response) => Promise.resolve(handler(request, response)).catch(error => { response.statusCode = 500; response.end(String(error)); }));
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
};
const read = async request => { const parts = []; for await (const part of request) parts.push(part); return Buffer.concat(parts); };

// The image layout without an image. /tmp and /opt/session-agent of the machine this runs on stay untouched.
const runtime = path.join(home, 'rt'), tmp = path.join(home, 'tmp');
fs.mkdirSync(tmp);
for (const dir of ['browser', 'common', 'claude', 'files']) fs.cpSync(path.join(source, dir), path.join(runtime, dir), { recursive: true });
for (const name of fs.readdirSync(runtime, { recursive: true }).filter(name => /\.(js|mjs)$/.test(name))) {
  const file = path.join(runtime, name), text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replaceAll('/opt/session-agent', runtime).replaceAll("'/tmp", `'${tmp}`).replaceAll('/secrets/', `${home}/none/`));
}
fs.symlinkSync(path.resolve(MODULES), path.join(runtime, 'node_modules'));
const { sessionSystemPrompt } = createRequire(import.meta.url)(path.join(runtime, 'common/platform-capabilities.js'));

const site = await listen((request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end('<h1>Check your phone</h1><p>We sent a 6-digit code.</p><input name=code aria-label=Code>');
});
const page = site.base.replace('127.0.0.1', 'localhost') + '/login?next=private-path';

// The cluster: one current run and one browser pod.
let now = { job: 'job-1', pod: 'pod-1' }, browser = null;
const stopBrowser = async () => {
  const stopping = browser; browser = null;
  if (!stopping) return;
  await stopping.supervisor.shutdown();
  for (const step of stopping.cleanup.reverse()) await step().catch(() => {});
};
let starts = 0;
const cluster = await listen(async (request, response) => {
  if (request.url === '/run') return response.end(JSON.stringify(now));
  if (request.method === 'DELETE') { await stopBrowser(); return response.end(); }
  if (request.method === 'POST') {
    const env = JSON.parse(await read(request)), cleanup = [];
    starts += 1;
    const supervisor = new BrowserSupervisor({ cdpUrl: await launchBrowser({ diagnostic() {} }, cleanup), callbackUrl: env.AGENTHUB_BROWSER_CALLBACK_URL, token: env.AGENTHUB_BROWSER_LEASE_TOKEN,
      leaseId: env.AGENTHUB_BROWSER_LEASE_ID, preparationUrl: env.AGENTHUB_BROWSER_PREPARATION_URL });
    await supervisor.start();
    browser = { leaseId: env.AGENTHUB_BROWSER_LEASE_ID, supervisor, cleanup };
    return response.end();
  }
  response.end(JSON.stringify({ leaseId: browser?.leaseId ?? null }));
});

// Two hubs behind one address, as in the cluster. `serving` is the one that answers.
const hubs = [], schema = 'blocked_' + process.pid;
let serving = 0;
const asked = [];
const front = await listen(async (request, response) => {
  const body = await read(request);
  const answer = await fetch(hubs[serving].base + request.url, { method: request.method, body: body.length ? body : undefined,
    headers: Object.fromEntries(Object.entries(request.headers).filter(([name]) => !['host', 'connection', 'content-length', 'transfer-encoding'].includes(name))) });
  const text = Buffer.from(await answer.arrayBuffer());
  asked.push({ hub: serving, path: request.url, status: answer.status, body: body.toString().slice(0, 300), answer: text.toString().slice(0, 300) });
  response.writeHead(answer.status, { 'Content-Type': answer.headers.get('content-type') ?? 'text/plain' });
  response.end(text);
  // The hub is replaced between the block and the end of the run.
  if (request.url.endsWith('/blocked') && answer.ok && serving === 0) { hubs[0].process.kill('SIGKILL'); serving = 1; }
});
for (const _ of [0, 1]) {
  const free = await listen(() => {}); free.close();
  const log = fs.openSync(path.join(home, 'hub.log'), 'a');
  const child = spawn('dotnet', [HUB, free.base.split(':').pop(), cluster.base + '/', front.base, schema], { stdio: ['ignore', log, log] });
  hubs.push({ base: free.base, process: child });
  for (let i = 0; ; i++) {
    if (child.exitCode !== null || i > 150) throw new Error(fs.readFileSync(path.join(home, 'hub.log'), 'utf8').slice(-3000));
    try { await fetch(free.base); break; } catch { await sleep(200); }
  }
}
await fetch(front.base + '/proof/session', { method: 'POST' });
const seen = async () => (await fetch(front.base + '/proof/seen')).json();

// The model: a list of tool calls, one a turn, and then a text.
let steps = [], text = '';
const results = [];
const offered = new Map();
const model = await listen(async (request, response) => {
  let turn = {}; try { turn = JSON.parse(await read(request)); } catch { /* A probe without a body. */ }
  if (!turn.stream) return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant',
    model: 'm', content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  for (const tool of turn.tools ?? []) offered.set(tool.name, tool.description);
  for (const part of [turn.messages?.at(-1)?.content ?? []].flat()) if (part.type === 'tool_result') results.push(JSON.stringify(part.content));
  const step = (turn.tools ?? []).some(tool => tool.name.endsWith('browser_navigate')) ? steps.shift() : undefined;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', { message: { id: 'm' + Math.random(), type: 'message', role: 'assistant', model: 'm', content: [], usage: { input_tokens: 1, output_tokens: 1 } } });
  event('content_block_start', { index: 0, content_block: step ? { type: 'tool_use', id: 'toolu_' + Math.random().toString(36).slice(2), name: 'mcp__agenthub_browser__' + step[0], input: {} } : { type: 'text', text: '' } });
  event('content_block_delta', { index: 0, delta: step ? { type: 'input_json_delta', partial_json: JSON.stringify(step[1]) } : { type: 'text_delta', text } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: step ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } });
  event('message_stop', {}); response.end();
});

/** One run: the shipped session agent with the Claude driver, which starts the real CLI, until its pod would end. */
async function run() {
  const folder = fs.mkdtempSync(path.join(home, 'run-'));
  fs.mkdirSync(path.join(folder, 'work'));
  const callback = { AGENTHUB_CALLBACK_URL: `${front.base}/internal/sessions/s1`, AGENTHUB_CALLBACK_TOKEN: 'synthetic', AGENTHUB_SESSION_ID: 's1', AGENTHUB_MODE: 'Scheduled',
    AGENTHUB_RUN_UID: now.job, AGENTHUB_POD_UID: now.pod };
  const mcp = path.join(folder, 'mcp.json');
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { agenthub_browser: { command: 'node', args: [path.join(runtime, 'browser/server.mjs')], env: callback } } }));
  const port = await listen(() => {}); port.close();
  const pod = spawn('node', [path.join(runtime, 'common/server.js')], { cwd: path.join(folder, 'work'), stdio: ['ignore', 'pipe', 'pipe'], env: {
    PATH: `${path.dirname(path.resolve(CLAUDE))}:${process.env.PATH}`, HOME: folder, TMPDIR: tmp, TERM: 'xterm-256color', RUNTIME: runtime, ...callback,
    AGENTHUB_DRIVER: path.join(runtime, 'claude/driver.js'), AGENTHUB_BROWSER_ENABLED: '1', AGENTHUB_PORT: port.base.split(':').pop(), AGENTHUB_WORKDIR: path.join(folder, 'work'), AGENTHUB_WORKSPACE_ROOT: path.join(folder, 'work'),
    AGENTHUB_PROMPT: 'Download the latest invoice.', AGENTHUB_MCP_CONFIG: mcp, AGENTHUB_AUTO_APPROVE: '1', AGENTHUB_MODEL_DISCOVERY: '0',
    AGENTHUB_ALLOWED_MCP_TOOLS: '["mcp__agenthub_browser__*"]', AGENTHUB_CLAUDE_SESSION_ID: crypto.randomUUID(),
    ANTHROPIC_API_KEY: 'stand-in', ANTHROPIC_BASE_URL: model.base, ENABLE_TOOL_SEARCH: 'false', DISABLE_AUTOUPDATER: '1' } });
  let output = '';
  for (const stream of [pod.stdout, pod.stderr]) stream.on('data', part => { output += part; });
  const limit = setTimeout(() => pod.kill('SIGKILL'), 120_000);
  const code = await new Promise(done => pod.once('exit', done));
  clearTimeout(limit);
  if (process.env.VERBOSE) console.log(output.slice(-3000));
  return code;
}

try {
  // The agent finishes normally, after trying the browser once more.
  steps = [['browser_navigate', { url: page }], ['browser_blocked', { kind: 'code' }], ['browser_navigate', { url: page }]];
  text = 'Stopped at a sign-in: the invoice page asked for a code. Two of three invoices are saved.';
  const first = await run();
  const blocked = await seen();
  check('the tool is offered, and its text says when to use it', /only when the task itself cannot be done/.test(offered.get('mcp__agenthub_browser__browser_blocked')));
  check('the agent hears the host of the page and nothing else of its address', /localhost/.test(results[1]) && !results[1].includes('private-path'), results[1]);
  check('its next call gets no browser', /browser_run_blocked/.test(results[2]) && starts === 1, results[2]);
  check('the hub that stored the block is gone, the other one took the end', asked.some(x => x.path.endsWith('/status') && x.hub === 1 && x.body.includes('Succeeded') && x.status === 200));
  check('the pod ends with an error', first === 1, `(exit code ${first})`);
  check('the run has failed, with the reason', blocked.status === 'Failed' && blocked.failureReason === 'The run stopped: localhost asks for a code. Do the task in a session and enter the code in its browser.', blocked.failureReason);
  check('the chat message has the reason and the agent’s text', blocked.chat?.includes(blocked.failureReason) && blocked.chat.includes('Two of three invoices are saved.'), JSON.stringify(blocked.chat));
  check('no browser is left', blocked.browsers === 0 && browser === null);

  // The next run, and a request of the earlier one that arrives late.
  now = { job: 'job-2', pod: 'pod-2' };
  steps = [['browser_navigate', { url: page }]];
  text = 'All invoices are saved.';
  const going = run();
  for (let i = 0; !browser && i < 300; i++) await sleep(200);
  const late = await fetch(front.base + '/internal/sessions/s1/browser/blocked', { method: 'POST', body: '{"kind":"captcha"}',
    headers: { 'Content-Type': 'application/json', 'X-Agent-Token': 'synthetic', 'X-Agent-Run': 'job-1', 'X-Agent-Pod': 'pod-1' } });
  const second = await going, next = await seen();
  check('a late block of the earlier run is refused', late.status === 401, `(${late.status})`);
  check('the next run has a browser and succeeds', second === 0 && starts === 2 && next.status === 'Succeeded' && next.failureReason === null, `(exit code ${second}, ${next.status})`);
} catch (error) {
  failed += 1; console.log(error);
} finally {
  await stopBrowser();
  await fetch(hubs[serving].base + '/proof', { method: 'DELETE' }).catch(() => {});
  for (const hub of hubs) hub.process.kill('SIGKILL');
  for (const server of [model, front, cluster, site]) server.close();
  if (failed) { console.log(fs.readFileSync(path.join(home, 'hub.log'), 'utf8').slice(-2000)); for (const x of asked.filter(x => /browser|status/.test(x.path))) console.log(JSON.stringify(x)); results.forEach(r => console.log(r.slice(0, 400))); }
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
