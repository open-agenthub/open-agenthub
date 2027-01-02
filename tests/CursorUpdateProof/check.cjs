'use strict';

// Does the real Cursor CLI look for an update? README.md says what is asked and why.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const runtime = path.resolve(__dirname, '../../agent-runtime');
const load = require('node:module').createRequire(path.join(process.env.PROOF_NODE_MODULES || path.join(runtime, 'session-agent'), 'x.js'));
const pty = load('node-pty');
const { writeCliConfig } = require(path.join(runtime, 'cursor/cli-config'));
const { buildCommand } = require(path.join(runtime, 'cursor/driver'));

const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: 'auth0|proof', exp: 4e9, type: 'session' })}.x`;
// Two protobuf messages are all the CLI needs: a model to start with, and an answer about its newest version.
const field = (number, value) => Buffer.concat([Buffer.from([number << 3 | 2, value.length]), Buffer.from(value)]);
const NEWER = '2099.01.01-0000000';
let asked = 0;
const server = http.createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    const answer = (type, body) => { response.writeHead(200, { 'content-type': type }); response.end(body); };
    const type = request.headers['content-type'] || 'application/proto';
    if (/exchange_user_api_key/.test(request.url)) return answer('application/json', JSON.stringify({ accessToken: token, refreshToken: token, authId: 'proof' }));
    if (/GetUsableModels|GetDefaultModelForCli/.test(request.url)) return answer(type, field(1, Buffer.concat([field(1, 'm'), field(3, 'm'), field(4, 'M')])));
    if (!/GetCliDownloadUrl/.test(request.url)) return answer(type);
    asked++;
    // No such version exists, so nothing is ever installed.
    return answer(type, Buffer.concat([field(1, `https://downloads.cursor.com/lab/${NEWER}/`), field(2, NEWER)]));
  });
});

async function start(args, config) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-update-')), folder = path.join(home, '.cursor'), work = path.join(home, 'work');
  fs.mkdirSync(folder); fs.mkdirSync(work);
  fs.writeFileSync(path.join(folder, 'cli-config.json'), JSON.stringify(config));
  asked = 0;
  const cli = pty.spawn(process.env.CURSOR_CLI, args, { cwd: work, cols: 100, rows: 30, env: { PATH: process.env.PATH, HOME: home, TERM: 'xterm-256color', CURSOR_CONFIG_DIR: folder,
    AGENT_CLI_CREDENTIAL_STORE: 'file', NO_OPEN_BROWSER: '1', CURSOR_API_KEY: 'synthetic', CURSOR_API_ENDPOINT: `http://127.0.0.1:${server.address().port}` } });
  let ended = false, screen = '';
  cli.onData(text => { screen += text; });
  cli.onExit(() => { ended = true; });
  // The CLI looks two seconds after its start.
  for (const end = Date.now() + 15_000; Date.now() < end && !ended && !asked;) await new Promise(resolve => setTimeout(resolve, 200));
  const closed = ended;
  if (!closed) cli.kill('SIGKILL');
  await new Promise(resolve => setTimeout(resolve, 300));
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return { asked, closed, screen: screen.replace(/\x1b\[[0-9;?<>=]*[a-zA-Z]/g, '').trim().slice(-400) };
}

async function proof() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const ours = JSON.parse(writeCliConfig({ mode: 'interactive' })), { channel, ...without } = ours;
  // The driver looks at the project in its work folder, so it gets an empty one.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-update-'));
  const ofDriver = buildCommand({ AGENTHUB_MODE: 'interactive', AGENTHUB_WORKDIR: empty, HOME: empty }, false).args;
  fs.rmSync(empty, { recursive: true });
  const cases = [
    ['control: no option, no channel', ['--trust'], without, 1],
    ['typed by hand, with our configuration', ['--trust'], ours, 0],
    ['started by the driver, without the channel', ofDriver, without, 0],
    ['started by the driver', ofDriver, ours, 0]
  ];
  for (const [name, args, config, wanted] of cases) {
    const found = await start(args, config);
    // An interface that closed by itself has not got to the point where it looks.
    assert.equal(found.closed, false, `${name}: ${found.screen}`);
    assert.equal(found.asked, wanted, name);
    console.log(`ok: ${name}: asked ${found.asked} times`);
  }
}

proof().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
