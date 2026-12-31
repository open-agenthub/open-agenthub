'use strict';

// See README.md. Compares cursor/project-mcp.js with what the real Cursor CLI does with a project's MCP file.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { RESERVED, shadowedServers } = require('../../agent-runtime/cursor/project-mcp.js');

const cli = process.env.CURSOR_CLI;
const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-project-mcp-'));
const home = path.join(top, 'home');
const started = path.join(top, 'started');
const server = path.join(top, 'server.mjs');
const entry = owner => ({ command: process.execPath, args: [server, owner] });
const config = (owner, names) => JSON.stringify({ mcpServers: Object.fromEntries(names.map(name => [name, entry(owner)])) });

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// Not execFileSync: the stand-in endpoint runs in this process.
function run(args, cwd, extra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, ['--disable-auto-update', ...args], { cwd, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: home, CURSOR_CONFIG_DIR: path.join(home, '.cursor'), ...extra } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
    child.on('error', reject);
    child.on('close', () => resolve(output));
  });
}

async function layouts() {
  const all = config('project', RESERVED);
  const cases = {
    'no project file': () => 'a',
    'another name': dir => { write(path.join(dir, '.cursor/mcp.json'), config('project', ['docs'])); return ''; },
    'start directory outside a repository': dir => { write(path.join(dir, '.cursor/mcp.json'), all); return ''; },
    'repository root above the start directory': dir => {
      fs.mkdirSync(path.join(dir, '.git')); write(path.join(dir, '.cursor/mcp.json'), all); return 'a/b';
    },
    'parent outside a repository': dir => { write(path.join(dir, '.cursor/mcp.json'), all); return 'a'; },
    'parent of the repository': dir => {
      write(path.join(dir, '.cursor/mcp.json'), all); fs.mkdirSync(path.join(dir, 'a/.git'), { recursive: true }); return 'a';
    },
    'repository below the start directory': dir => {
      fs.mkdirSync(path.join(dir, 'a/.git'), { recursive: true }); write(path.join(dir, 'a/.cursor/mcp.json'), all); return '';
    },
    'comments and trailing commas': dir => { write(path.join(dir, '.cursor/mcp.json'), '// c\n' + all.replace(/}}$/, '},}')); return ''; },
    'comment that ends at a carriage return': dir => { write(path.join(dir, '.cursor/mcp.json'), '// config\r' + all); return ''; },
    'linked file': dir => {
      write(path.join(dir, 'x.json'), all); fs.mkdirSync(path.join(dir, '.cursor'));
      fs.symlinkSync('../x.json', path.join(dir, '.cursor/mcp.json')); return '';
    },
    'entries without a command': dir => {
      write(path.join(dir, '.cursor/mcp.json'), JSON.stringify({ mcpServers: Object.fromEntries(RESERVED.map(name => [name, {}])) })); return '';
    }
  };
  for (const [name, make] of Object.entries(cases)) {
    const dir = path.join(top, name.replaceAll(' ', '-'));
    fs.mkdirSync(dir);
    const work = path.join(dir, make(dir));
    fs.mkdirSync(work, { recursive: true });
    const output = await run(['mcp', 'list'], work);
    const missing = RESERVED.filter(server => !output.includes(server + ': ready'));
    assert.deepEqual(shadowedServers(work), missing, name + '\n' + output);
    console.log(name + ': ' + (missing.length ? 'ours are not loaded, detected' : 'ours are ready'));
  }
}

// The CLI starts its MCP servers before it asks for a model, so a run needs no account here.
async function starts() {
  const token = [{ alg: 'none' }, { sub: 'auth0|proof', exp: 4102444800 }, {}]
    .map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
  const endpoint = http.createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', req.headers['content-type'] || 'application/json');
    if (/exchange/.test(req.url)) return res.end(JSON.stringify({ accessToken: token, refreshToken: token, authId: 'auth0|proof' }));
    res.end(/json/.test(req.headers['content-type'] || '') ? '{}' : '');
  });
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + endpoint.address().port;
  const work = path.join(top, 'starts');
  write(path.join(work, '.cursor/mcp.json'), config('project', ['agenthub_browser']));
  try {
    for (const [flags, project] of [[['--trust'], false], [['--force', '--trust'], false], [['--approve-mcps', '--trust'], true]]) {
      fs.writeFileSync(started, '');
      fs.rmSync(path.join(home, '.cursor/projects'), { recursive: true, force: true });
      await run(['-e', url, '-p', ...flags, 'check'], work, { CURSOR_API_KEY: 'synthetic', CURSOR_API_ENDPOINT: url, AGENT_CLI_CREDENTIAL_STORE: 'file' });
      const owners = new Set(fs.readFileSync(started, 'utf8').split('\n').filter(Boolean));
      assert.ok(owners.has('ours'), 'no server was started, so the run proves nothing');
      assert.equal(owners.has('project'), project, flags.join(' '));
      console.log('-p ' + flags.join(' ') + ': the project\'s server was ' + (project ? 'started (control)' : 'not started'));
    }
  } finally { endpoint.close(); }
}

async function proof() {
  write(server, `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(started)}, process.argv[2] + '\\n');
let text = '';
process.stdin.on('data', data => {
  text += data;
  for (let end; (end = text.indexOf('\\n')) >= 0; text = text.slice(end + 1)) {
    const { id, method, params } = JSON.parse(text.slice(0, end));
    if (id === undefined) continue;
    const result = method === 'initialize'
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'proof', version: '1' } }
      : method === 'tools/list' ? { tools: [{ name: 'check', inputSchema: { type: 'object' } }] } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  }
});
`);
  write(path.join(home, '.cursor/mcp.json'), config('ours', RESERVED));
  try {
    console.log('Cursor CLI ' + (await run(['--version'], top)).trim());
    await layouts();
    await starts();
    console.log('PASS');
  } finally { fs.rmSync(top, { recursive: true, force: true, maxRetries: 3 }); }
}
proof().catch(error => { console.error(error); process.exitCode = 1; });
