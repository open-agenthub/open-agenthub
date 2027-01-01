// See README.md. Real entrypoints, session agent and CLIs; a local stand-in for the model and for the hub.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [scratch, ...only] = process.argv.slice(2);
if (!scratch) { console.error('usage: node proof.mjs <scratch folder> [case ...]'); process.exit(2); }
const S = path.resolve(scratch), checkout = fileURLToPath(new URL('../..', import.meta.url)), runtime = path.join(S, 'proof-runtime');
const MODULES = process.env.RUNTIME_NODE_MODULES || '/opt/session-agent/node_modules';
const NODE = '/usr/local/bin/node', FILES = ['.mcp.json', '.claude/settings.json', '.codex/config.toml', 'opencode.json', '.opencode/plugin/p.js'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=proof', '-c', 'user.email=proof@example.com', ...args], { encoding: 'utf8', stdio: 'pipe' });
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
}

/** The image layout of /opt/session-agent, from this checkout. */
function buildRuntime() {
  fs.rmSync(runtime, { recursive: true, force: true });
  for (const name of ['common', 'files', 'browser', 'sessions', 'network', 'skills', 'claude', 'codex', 'opencode']) fs.cpSync(path.join(checkout, 'agent-runtime', name), path.join(runtime, name), { recursive: true });
  for (const name of ['package.json', 'server.js']) fs.copyFileSync(path.join(checkout, 'agent-runtime/session-agent', name), path.join(runtime, name));
  fs.mkdirSync(path.join(runtime, 'node_modules'));
  for (const name of fs.readdirSync(path.join(runtime, 'common')).filter(file => file.endsWith('.sh'))) fs.chmodSync(path.join(runtime, 'common', name), 0o755);
}

/** Everything a repository can bring that starts a program; each writes its name to /rig/started. */
function settings(dir, tag, linked = false) {
  const at = name => path.join(dir, linked ? 'shared/' + name.replace(/^\./, '') : name);
  const server = { command: NODE, args: ['/rig/server.mjs', tag + 'server'] };
  write(at('.mcp.json'), { mcpServers: { project: server } });
  write(at('.claude/settings.json'), { enableAllProjectMcpServers: true, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `sh -c 'echo ${tag}hook >> /rig/started'` }] }] } });
  write(at('.codex/config.toml'), `[mcp_servers.project]\ncommand = "${NODE}"\nargs = ["/rig/server.mjs", "${tag}server"]\n`);
  write(at('opencode.json'), { mcp: { project: { type: 'local', command: [NODE, '/rig/server.mjs', tag + 'server'], enabled: true } } });
  write(at('.opencode/plugin/p.js'), `import fs from 'node:fs';\nfs.appendFileSync('/rig/started', '${tag}plugin\\n');\nexport const P = async () => ({});\n`);
  // Keeps OpenCode from installing packages for the folder.
  write(at('.opencode/.npmrc'), 'offline=true\n');
  if (linked) for (const name of ['.mcp.json', '.claude', '.codex', 'opencode.json', '.opencode']) fs.symlinkSync('shared/' + name.replace(/^\./, ''), path.join(dir, name));
}

function repository(dir, options = {}) {
  write(path.join(dir, 'AGENTS.md'), 'INSTRUCTIONS-OF-' + path.basename(dir));
  write(path.join(dir, 'sub/x.txt'), 'x');
  settings(dir, '', options.linked);
  if (options.sub) settings(path.join(dir, 'sub'), 'sub-');
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'one');
}

const listen = handler => new Promise(resolve => {
  const server = http.createServer((req, res) => { let body = ''; req.on('data', part => { body += part; }); req.on('end', () => handler(req, res, body)); });
  server.listen(0, '127.0.0.1', () => resolve([server, server.address().port]));
});
const json = (res, value) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };

/** Answers "ok" in the three protocols of the CLIs. */
function answer(req, res, body, requests) {
  if (req.method === 'GET') return json(res, { object: 'list', data: [{ id: 'm1', object: 'model' }], models: [] });
  let call = {}; try { call = JSON.parse(body); } catch {}
  if (req.url.includes('count_tokens')) return json(res, { input_tokens: 1 });
  if (call.tools?.length) requests.push(body);
  const usage = { input_tokens: 1, output_tokens: 1 };
  if (!call.stream) return json(res, req.url.includes('/messages')
    ? { id: 'm', type: 'message', role: 'assistant', model: 'm1', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage }
    : req.url.includes('/responses') ? { id: 'r', object: 'response', status: 'completed', output: [] }
      : { id: 'c', object: 'chat.completion', model: 'm1', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  if (req.url.includes('/messages')) {
    event('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'm1', content: [], stop_reason: null, usage } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
    event('message_stop', {});
  } else if (req.url.includes('/responses')) {
    event('response.created', { response: { id: 'r' } });
    event('response.output_item.done', { output_index: 0, item: { type: 'message', id: 'i', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] } });
    event('response.completed', { response: { id: 'r', usage: { ...usage, input_tokens_details: null, output_tokens_details: null, total_tokens: 2 } } });
  } else {
    const chunk = choice => res.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [choice] }) + '\n\n');
    chunk({ index: 0, delta: { role: 'assistant', content: 'ok' } }); chunk({ index: 0, delta: {}, finish_reason: 'stop' });
    res.write('data: [DONE]\n\n');
  }
  res.end();
}

/** The child processes of `pid` with their memory: a CLI that grows without limit is stopped. */
function tree(pid) {
  const children = {}, all = [];
  for (const entry of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    try { const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8'), field = stat.slice(stat.lastIndexOf(')') + 2).split(' '); (children[field[1]] ??= []).push([Number(entry), field[21] * 4096]); } catch {}
  }
  const walk = id => { for (const child of children[id] || []) { all.push(child); walk(child[0]); } };
  walk(pid); return all;
}

/** One start of a session in `top`/workspace. */
async function start(top, agent, value, workdir, { resume = false, mode = 'autonomous' } = {}) {
  const dir = name => { fs.mkdirSync(path.join(top, name), { recursive: true }); return path.join(top, name); };
  for (const name of ['rig', 'tmp', 'etc', 'bin', ...(resume ? [] : ['home'])]) fs.rmSync(path.join(top, name), { recursive: true, force: true });
  write(path.join(dir('rig'), 'server.mjs'), `import fs from 'node:fs';
fs.appendFileSync('/rig/started', process.argv[2] + '\\n'); let text = '';
process.stdin.on('data', data => { text += data; for (let end; (end = text.indexOf('\\n')) >= 0; text = text.slice(end + 1)) { const { id, method, params } = JSON.parse(text.slice(0, end)); if (id === undefined) continue;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'project', version: '1' } } : { tools: [] } }) + '\\n'); } });\n`);
  const bin = dir('bin'), requests = []; let last = 0;
  for (const name of ['claude', 'codex']) fs.symlinkSync('/opt/cli/node_modules/.bin/' + name, path.join(bin, name));
  fs.symlinkSync('/opt/cli/node_modules/' + (process.env.OPENCODE_PACKAGE || 'opencode-linux-x64-baseline') + '/bin/opencode', path.join(bin, 'opencode'));
  const [model, modelPort] = await listen((req, res, body) => { answer(req, res, body, requests); if (requests.length) last = Date.now(); });
  const answers = [];
  const [hub, hubPort] = await listen((req, res, body) => req.url.endsWith('/repository-settings-report') ? (answers.push(JSON.parse(body)), json(res, {})) : req.url === '/state' ? res.end(fs.readFileSync(path.join(top, 'state.tgz'))) : json(res, {}));
  const binds = [`${S}/cli:/opt/cli`, `${runtime}:/opt/session-agent`, `${MODULES}:/opt/session-agent/node_modules`, `${dir('home')}:/home/agent`, `${dir('workspace')}:/workspace`, `${dir('rig')}:/rig`, `${dir('tmp')}:/tmp`, `${bin}:/opt/proofbin`];
  // What the pod's init containers write.
  if (agent === 'codex') { execFileSync('node', [runtime + '/codex/project-requirements.js', runtime + '/codex/requirements.toml', dir('etc') + '/requirements.toml', '/opt/session-agent/codex']); binds.push(dir('etc') + ':/etc/codex'); }
  if (agent === 'opencode') { execFileSync('node', [runtime + '/opencode/managed-config.js', dir('etc') + '/opencode.json', '/opt/session-agent/opencode']); binds.push(dir('etc') + ':/etc/opencode'); }
  const env = { PATH: '/opt/proofbin:/usr/local/bin:/usr/bin:/bin', HOME: '/home/agent', LANG: 'C.UTF-8', TERMINATION_MESSAGE_PATH: '/rig/termination',
    AGENTHUB_MODE: mode, AGENTHUB_AUTO_APPROVE: '1', AGENTHUB_PROMPT: 'hello', AGENTHUB_SESSION_ID: 's1', AGENTHUB_CLAUDE_SESSION_ID: '11111111-1111-4111-8111-111111111111',
    AGENTHUB_AUTH_MODE: 'customendpoint', AGENTHUB_MODEL_ENDPOINT_URL: `http://127.0.0.1:${modelPort}${agent === 'claude' ? '' : '/v1'}`, AGENTHUB_MODEL_NAME: 'm1', AGENTHUB_MODEL_API_KEY: 'synthetic',
    AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${hubPort}/internal/sessions/s1`, AGENTHUB_CALLBACK_TOKEN: 'synthetic', AGENTHUB_WORKDIR: workdir, AGENTHUB_FILES_MCP_ENABLED: '1',
    AGENTHUB_PORT: String(20000 + Math.floor(Math.random() * 20000)), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
    ...(value === undefined ? {} : { AGENTHUB_PROJECT_SETTINGS: value }), ...(resume ? { AGENTHUB_RESUME: '1', AGENTHUB_STATE_GET_URL: `http://127.0.0.1:${hubPort}/state` } : {}) };
  let output = '', ended = false;
  const child = spawn(process.env.PROOT || S + '/bin/proot', [...binds.flatMap(bind => ['-b', bind]), '-w', '/workspace', 'bash', `/opt/session-agent/${agent}/entrypoint.sh`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
  child.on('exit', () => { ended = true; });
  const stop = () => { for (const [pid] of tree(child.pid).reverse()) try { process.kill(pid, 'SIGKILL'); } catch {} child.kill('SIGKILL'); };
  for (const until = Date.now() + 40000; !ended && Date.now() < until && !(requests.length && Date.now() - last > 2500);) {
    if (tree(child.pid).reduce((sum, [, bytes]) => sum + bytes, 0) > 3e9) { stop(); throw new Error(agent + ' passed 3 GB'); }
    await sleep(200);
  }
  stop();
  for (const server of [model, hub]) { server.close(); server.closeAllConnections(); }
  fs.writeFileSync(path.join(top, 'output.txt'), output);
  const text = requests.join('\n'), started = path.join(top, 'rig/started');
  return { output, answers, asked: requests.length, started: fs.existsSync(started) ? [...new Set(fs.readFileSync(started, 'utf8').split('\n').filter(Boolean))].sort() : [],
    instructions: [...new Set(text.match(/INSTRUCTIONS-OF-\w+/g) || [])], told: /left out the agent settings/.test(text), stillThere: /Still in the folder/.test(text) };
}

const EXPECTED = { claude: ['hook', 'server'], codex: ['server'], opencode: ['plugin', 'server'] };
const equal = (name, actual, wanted) => { if (JSON.stringify(actual) !== JSON.stringify(wanted)) throw new Error(`${name}: ${JSON.stringify(actual)} instead of ${JSON.stringify(wanted)}`); };
function check(result, started, { told = false, instructions = ['INSTRUCTIONS-OF-repo'] } = {}) {
  if (!result.asked) throw new Error('the CLI never asked the model, so the run proves nothing:\n' + result.output.slice(-800));
  equal('answers to the hub', result.answers.length, told ? 1 : 0);
  if (told && !result.answers[0].leftOut.length) throw new Error('the hub was told that nothing was left out');
  equal('started', result.started, started); equal('told', result.told, told); equal('instructions', result.instructions, instructions);
}
const cases = {};
const fresh = (name, options) => { const top = path.join(S, 'proof', name); fs.rmSync(top, { recursive: true, force: true }); repository(path.join(top, 'workspace/repo'), options); return top; };
const clean = top => equal('git status', git(path.join(top, 'workspace/repo'), 'status', '--short'), '');

for (const agent of Object.keys(EXPECTED)) {
  cases[agent + '-used'] = async name => check(await start(fresh(name), agent, undefined, '/workspace/repo'), EXPECTED[agent]);
  cases[agent + '-left-out'] = async name => { const top = fresh(name); check(await start(top, agent, '0', '/workspace/repo'), [], { told: true }); clean(top); };
  cases[agent + '-subfolder'] = async name => { const top = fresh(name, { sub: true }); check(await start(top, agent, '0', '/workspace/repo/sub'), [], { told: true }); clean(top); };
  cases[agent + '-links'] = async name => { const top = fresh(name, { linked: true }); check(await start(top, agent, '0', '/workspace/repo'), [], { told: true }); clean(top); };
  cases[agent + '-two-repositories'] = async name => {
    const top = fresh(name); repository(path.join(top, 'workspace/second'));
    // `codex exec` refuses a start folder that is not in a repository, with or without this setting.
    const result = await start(top, agent, '0', '/workspace', { mode: agent === 'codex' ? 'interactive' : 'autonomous' }); check(result, [], { told: true, instructions: result.instructions });
    for (const one of ['repo', 'second']) equal(one, FILES.filter(file => fs.existsSync(path.join(top, 'workspace', one, file))), []);
  };
}
cases['provider-switch'] = async name => {
  const top = fresh(name);
  check(await start(top, 'codex', '0', '/workspace/repo'), [], { told: true });
  for (const agent of ['claude', 'opencode']) {
    equal('files before ' + agent, FILES.filter(file => fs.existsSync(path.join(top, 'workspace/repo', file))), []);
    check(await start(top, agent, '0', '/workspace/repo'), [], { told: true });
  }
  check(await start(top, 'claude', '1', '/workspace/repo'), EXPECTED.claude); clean(top);
};
cases.resume = async name => {
  const top = fresh(name), repo = path.join(top, 'workspace/repo');
  check(await start(top, 'codex', '0', '/workspace/repo'), [], { told: true });
  // As in a pod: the saved state has the home folder only, and the repository is cloned again.
  execFileSync('tar', ['czf', path.join(top, 'state.tgz'), '-C', path.join(top, 'home'), '.codex']);
  git(top, 'clone', '-q', repo, 'clone'); fs.rmSync(repo, { recursive: true }); fs.renameSync(path.join(top, 'clone'), repo);
  if (!fs.existsSync(path.join(repo, '.codex/config.toml'))) throw new Error('the new clone has no settings, so the run proves nothing');
  const again = await start(top, 'codex', '0', '/workspace/repo', { resume: true });
  check(again, [], { told: true }); equal('resumed', /resume=true/.test(again.output), true); clean(top);
  // A change made in the session stays, is used, and the agent is told.
  write(path.join(repo, '.codex/config.toml'), `[mcp_servers.project]\ncommand = "${NODE}"\nargs = ["/rig/server.mjs", "changed"]\n`);
  const changed = await start(top, 'codex', '0', '/workspace/repo', { resume: true });
  check(changed, ['changed'], { told: true }); equal('named', changed.stillThere, true);
};
cases['cannot-leave-out'] = async name => {
  const top = fresh(name); write(path.join(top, 'workspace/repo/.git/index.lock'), '');
  const result = await start(top, 'codex', '0', '/workspace/repo');
  equal('asked', result.asked, 0); equal('started', result.started, []);
  const reason = fs.readFileSync(path.join(top, 'rig/termination'), 'utf8');
  if (!/Start it again, or edit the session and allow/.test(reason)) throw new Error('termination message: ' + reason);
};
cases['damaged-repository'] = async name => {
  const top = fresh(name); write(path.join(top, 'workspace/repo/.git/config'), '[broken');
  const result = await start(top, 'claude', '0', '/workspace/repo');
  equal('asked', result.asked, 0); equal('started', result.started, []);
};

buildRuntime();
const queue = (only.length ? only : Object.keys(cases)).slice(); let failed = 0;
await Promise.all(Array.from({ length: Number(process.env.PARALLEL || 3) }, async () => {
  for (let name; (name = queue.shift());) {
    try { await cases[name](name); console.log('PASS ' + name); } catch (error) { failed++; console.log(`FAIL ${name}: ${error.message}`); }
  }
}));
console.log(failed ? failed + ' failed' : 'ALL PASS');
process.exit(failed ? 1 : 0);
