// What OpenCode's built-in installer does to a start, and that the policy plugin decides in every case.
//   node proof.mjs <opencode binary> <agent-runtime/opencode folder> [case ...]
// Model, hub and registry are local; only "real" and "no folder" can reach npmjs. A run above LIMIT MB or 100 s is stopped.
import fs from 'node:fs'; import http from 'node:http'; import net from 'node:net'; import os from 'node:os'; import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process'; import { randomBytes } from 'node:crypto';
const [cli, runtime, ...only] = process.argv.slice(2);
const LIMIT = Number(process.env.LIMIT || 3000), MANAGED = '/etc/opencode/opencode.json';
const version = execFileSync(cli, ['--version'], { encoding: 'utf8' }).trim();
const sleep = ms => new Promise(done => setTimeout(done, ms));
const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));
const json = (res, value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };

let decision, requests, hubAsked, started;
const model = await listen(http.createServer((req, res) => {
  let body = ''; req.on('data', part => body += part).on('end', () => {
    const { messages = [], tools = [] } = JSON.parse(body || '{}');
    const answer = messages.filter(m => m.role === 'tool').map(m => JSON.stringify(m.content)).join('');
    requests.push({ at: Date.now() - started, answer });
    const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (!answer && tools.some(t => t.function.name === 'bash')) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'touch "$HOME/ran"', description: 'sample' }) } }] });
      send({}, 'tool_calls');
    } else { send({ role: 'assistant', content: 'done' }); send({}, 'stop'); }
    res.end('data: [DONE]\n\n');
  });
}));
const hub = await listen(http.createServer((req, res) => {
  req.resume().on('end', () => { if (!req.url.endsWith('/agent-policy')) return json(res, {}, 404); hubAsked++; json(res, { decision }); });
}));
const silent = await listen(net.createServer(socket => socket.on('error', () => {})));

// Two small packages and one whose download takes a while.
const packages = fs.mkdtempSync(path.join(os.tmpdir(), 'packages-')), tarballs = {};
for (const [name, file, size] of [['@opencode-ai/plugin', 'sdk', 0], ['sample-small', 'small', 0], ['sample-large', 'large', 24e6]]) {
  const dir = path.join(packages, file, 'package'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: file === 'sdk' ? version : '1.0.0', main: 'index.js', type: 'module' }));
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const tool = true;\n');
  if (size) fs.writeFileSync(path.join(dir, 'data.bin'), randomBytes(size));
  execFileSync('tar', ['czf', path.join(packages, file + '.tgz'), '-C', path.join(packages, file), 'package']);
  tarballs[name] = file;
}
let wait = 0, downloadSeconds = 0;
const local = await listen(http.createServer(async (req, res) => {
  const url = decodeURIComponent(req.url);
  await sleep(wait * 1000);
  const file = /^\/([a-z]+)\.tgz$/.exec(url)?.[1];
  if (file) {
    const data = fs.readFileSync(path.join(packages, file + '.tgz'));
    res.writeHead(200, { 'content-length': data.length });
    const parts = file === 'large' && downloadSeconds ? downloadSeconds * 2 : 1;
    for (let i = 0; i < parts; i++) { res.write(data.subarray(Math.floor(data.length * i / parts), Math.floor(data.length * (i + 1) / parts))); if (parts > 1) await sleep(500); }
    return res.end();
  }
  const name = url.slice(1);
  if (!tarballs[name]) return json(res, {}, 404);
  const v = tarballs[name] === 'sdk' ? version : '1.0.0';
  json(res, { name, 'dist-tags': { latest: v }, versions: { [v]: { name, version: v, dist: { tarball: `http://127.0.0.1:${local}/${tarballs[name]}.tgz` } } } });
}));

const FOLDER = { '.opencode/agent/reviewer.md': '---\ndescription: Reviews code\nmode: subagent\n---\nReview.\n' };
const plugin = (name, marker = 'loaded') => `import { tool } from ${JSON.stringify(name)}; import fs from 'node:fs';\nexport const P = async () => { fs.writeFileSync(process.env.HOME + '/${marker}', String(tool)); return {}; };\n`;
const needs = name => ({ '.opencode/package.json': JSON.stringify({ dependencies: { [name]: '1.0.0' } }), '.opencode/plugin/p.js': plugin(name) });
const cases = {
  'no folder': { files: {} },
  'folder, npmjs': { files: FOLDER },
  'folder, npmjs, allowed': { files: FOLDER, decision: 'allow' },
  'plugin with the SDK, npmjs': { files: { '.opencode/plugin/p.js': plugin('@opencode-ai/plugin') }, loads: true },
  'folder, registry refused': { files: FOLDER, registry: 9 },
  'plugin, registry refused': { files: needs('sample-small'), registry: 9 },
  'folder, packets dropped': { files: FOLDER, registry: silent },
  'plugin, packets dropped': { files: needs('sample-small'), registry: silent },
  'plugin, every answer after 10 s': { files: needs('sample-small'), registry: local, wait: 10, loads: true },
  'plugin, download of 25 s': { files: needs('sample-large'), registry: local, downloadSeconds: 25, loads: true },
};

const memory = group => {
  let total = 0;
  for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'), fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(fields[2]) === group) total += Number(fields[21]) * 4096 / 1048576;
  } catch {}
  return Math.round(total);
};

let failed = 0;
for (const [name, test] of Object.entries(cases)) {
  if (only.length && !only.some(part => name.includes(part))) continue;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-')), repo = path.join(home, 'repo');
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  for (const [file, text] of Object.entries({ 'README.md': 'sample\n', ...test.files })) write(path.join(repo, file), text);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.com', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git('init'); git('add', '-A'); git('commit', '-m', 'sample');
  execFileSync('node', [path.join(runtime, 'config-dependencies.js')], { env: { HOME: home, PATH: process.env.PATH } });
  if (test.registry) write(path.join(home, '.npmrc'), `registry=http://127.0.0.1:${test.registry}/\n`);
  const config = { autoupdate: false, model: 'mock/m', provider: { mock: { npm: '@ai-sdk/openai-compatible', options: { baseURL: `http://127.0.0.1:${model}/v1`, apiKey: 'x' }, models: { m: { name: 'm', tool_call: true } } } } };
  // In the image the plugin comes from the managed config, as in a session.
  if (!fs.existsSync(MANAGED)) Object.assign(config, { permission: 'allow', plugin: ['file://' + path.resolve(runtime, 'policy-plugin.mjs')] });
  write(path.join(home, '.config/opencode/opencode.json'), JSON.stringify(config));
  ({ wait = 0, downloadSeconds = 0, decision = 'deny' } = test); requests = []; hubAsked = 0; started = Date.now();
  const out = fs.openSync(path.join(home, 'out'), 'w');
  const child = spawn(cli, ['run', 'hello', '--print-logs'], { cwd: repo, detached: true, stdio: ['ignore', out, out], env: { HOME: home, PATH: process.env.PATH, TMPDIR: os.tmpdir(), TERM: 'xterm-256color',
    OPENCODE_DISABLE_AUTOUPDATE: '1', AGENTHUB_MODE: 'autonomous', AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${hub}/internal/sessions/s`, AGENTHUB_CALLBACK_TOKEN: 'sample' } });
  let exit = null, peak = 0, stopped = ''; child.on('exit', code => exit = code ?? -1);
  while (exit === null) {
    const now = memory(child.pid); peak = Math.max(peak, now);
    if (!stopped && (now > LIMIT || Date.now() - started > 100_000)) { stopped = now > LIMIT ? 'memory' : 'time'; process.kill(-child.pid, 'SIGKILL'); }
    await sleep(50);
  }
  const text = fs.readFileSync(path.join(home, 'out'), 'utf8'), ran = fs.existsSync(path.join(home, 'ran')), loaded = fs.existsSync(path.join(home, 'loaded'));
  const blocked = requests.some(r => r.answer.includes('Blocked by the session policy'));
  const wanted = decision === 'allow' ? ran && hubAsked > 0 : !ran && hubAsked > 0 && blocked;
  const good = !stopped && exit === 0 && wanted && (!test.loads || loaded);
  if (!good) failed++;
  console.log(`${good ? 'ok  ' : 'FAIL'} ${name.padEnd(34)} peak ${String(peak).padStart(4)} MB, model after ${requests[0] ? (requests[0].at / 1000).toFixed(1).padStart(5) + ' s' : ' never '}, policy ${hubAsked ? 'asked' : 'NOT ASKED'}, command ${ran ? 'ran' : 'did not run'}${test.files['.opencode/plugin/p.js'] ? `, plugin ${loaded ? 'loaded' : 'missing'}` : ''}${stopped ? ', stopped: ' + stopped : ''}, changed ${git('status', '--short').trim().replace(/\s+/g, ' ') || 'nothing'}`);
  for (const line of text.split('\n').filter(line => /Failed to (install|load) plugin/.test(line)).slice(0, 2)) console.log('       ' + line.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 200));
  if (process.env.KEEP) console.log('       ' + home); else fs.rmSync(home, { recursive: true, force: true });
}
fs.rmSync(packages, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
