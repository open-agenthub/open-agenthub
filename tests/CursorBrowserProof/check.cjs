'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFileSync, spawn } = require('node:child_process');
const { PageTools } = require('../../browser-runtime/page-tools.mjs');
const { PageText } = require('../../browser-runtime/page-text.mjs');
const runtime = path.resolve(__dirname, '../../agent-runtime');
const load = createRequire(path.join(runtime, 'session-agent/package.json'));
const { Client } = load('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = load('@modelcontextprotocol/sdk/client/stdio.js');

async function proof(mode) {
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cursor-browser-proof-'));
  const config = path.join(home, '.cursor');
  fs.mkdirSync(config);
  const work = fs.mkdtempSync(path.join(home, 'work-'));
  for (const dir of ['common', 'cursor', 'browser'])
    fs.cpSync(path.join(runtime, dir), path.join(home, dir), { recursive: true });
  fs.symlinkSync(path.join(runtime, 'session-agent/node_modules'), path.join(home, 'node_modules'));
  // What Cursor really gives the server, not what the configuration asks for.
  const given = path.join(home, 'given.json');
  const names = ['AGENTHUB_MODE', 'AGENTHUB_RUN_UID', 'AGENTHUB_POD_UID'];
  fs.renameSync(path.join(home, 'browser/server.mjs'), path.join(home, 'browser/shipped.mjs'));
  fs.writeFileSync(path.join(home, 'browser/server.mjs'), `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(given)}, JSON.stringify(${JSON.stringify(names)}.map(name => process.env[name])));
await import('./shipped.mjs');
`);
  const page = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<title>Proof</title><button aria-label="Continue" onclick="this.textContent=123;this.ariaLabel=123">Continue</button>');
  });
  const actions = [];
  const hub = http.createServer(async (req, res) => {
    if (req.headers['x-agent-token'] !== 'synthetic' || req.method !== 'POST' ||
        !['/session/browser', '/session/browser/page'].includes(req.url)) {
      res.writeHead(403).end();
      return;
    }
    asked.push([req.headers['x-agent-run'], req.headers['x-agent-pod']]);
    // Keep the debugging address with the supervisor so a direct connection cannot pass the proof.
    if (req.url === '/session/browser') return res.end(JSON.stringify({ phase: 'Running' }));
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      actions.push(request.action);
      res.end(JSON.stringify(await tools.handle(request)));
    } catch (error) {
      console.error(error);
      res.writeHead(500).end();
    }
  });
  const client = new Client({ name: 'proof', version: '1' });
  const asked = [];
  let tools, chrome;
  try {
    for (const server of [hub, page]) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const env = {
      PATH: process.env.PATH, HOME: home, RUNTIME: home, CURSOR_CONFIG_DIR: config,
      AGENTHUB_BROWSER_ENABLED: '1', AGENTHUB_CALLBACK_TOKEN: 'synthetic',
      AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:' + hub.address().port + '/session',
      AGENTHUB_MODE: mode, ...(mode === 'scheduled' ? { AGENTHUB_RUN_UID: 'job-1', AGENTHUB_POD_UID: 'pod-1' } : {})
    };
    const run = [env.AGENTHUB_RUN_UID, env.AGENTHUB_POD_UID];
    const source = fs.readFileSync(path.join(home, 'cursor/entrypoint.sh'), 'utf8');
    execFileSync('bash', ['--norc', '-eu', '-c', source.slice(source.indexOf('# Policy before CLI'), source.indexOf('# State restore always'))], { env, cwd: home });
    if (process.env.CURSOR_CLI) {
      for (const args of [['list-tools', 'agenthub_browser'], ['disable', 'agenthub_browser'], ['list'], ['enable', 'agenthub_browser'], ['list']]) {
        const output = execFileSync(process.env.CURSOR_CLI, ['--disable-auto-update', 'mcp', ...args], { env, cwd: work, timeout: 120000, encoding: 'utf8' });
        console.log(output.trim());
        if (args[0] === 'list') assert.match(output, /agenthub_browser: (ready|disabled)/);
        if (args[0] === 'list-tools') {
          assert.match(output, /browser_navigate/);
          assert.deepEqual(JSON.parse(fs.readFileSync(given)), names.map(name => env[name] ?? null));
        }
      }
    }
    // The CLI lists tools but has no mcp call command. Use the same entry over stdio.
    const entry = JSON.parse(fs.readFileSync(path.join(config, 'mcp.json'))).mcpServers.agenthub_browser;
    for (const [key, ref] of Object.entries(entry.env)) {
      assert.equal(ref, '${env:' + key + '}');
      entry.env[key] = env[key];
    }
    chrome = spawn(process.env.CHROMIUM, ['--headless', '--remote-debugging-port=0', '--user-data-dir=' + path.join(home, 'profile'),
      ...(process.env.CHROMIUM_FLAGS || '').split(' ').filter(Boolean), 'about:blank'], { env: { HOME: home, PATH: env.PATH, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH, FONTCONFIG_FILE: process.env.FONTCONFIG_FILE }, stdio: ['ignore', 'ignore', 'pipe'] });
    const cdpEndpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Chromium startup timed out')), 30000);
      chrome.on('error', reject);
      chrome.on('exit', () => { clearTimeout(timer); reject(Error('Chromium stopped')); });
      chrome.stderr.on('data', data => {
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(data);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
    });
    tools = new PageTools(cdpEndpoint, new PageText().read);
    await client.connect(new StdioClientTransport(entry));
    assert.match(client.getInstructions(), mode === 'scheduled' ? /nobody can help/ : /shown live to the user/);
    async function call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result.content[0].text;
    }
    assert.match(await call('browser_navigate', { url: 'http://127.0.0.1:' + page.address().port }), /Proof/);
    const snapshot = await call('browser_snapshot');
    assert.match(snapshot, /Continue/);
    await call('browser_click', { ref: snapshot.match(/e\d+-\d+/)[0] });
    assert.equal(JSON.parse(await call('browser_snapshot')).elements[0].name, '123');
    assert.deepEqual(actions, ['open', 'navigate', 'snapshot', 'click', 'snapshot']);
    for (const headers of asked) assert.deepEqual(headers, run);
    console.log(mode + ': navigation, snapshot, click and changed snapshot passed.');
  } finally {
    await client.close();
    tools?.close();
    if (chrome?.exitCode === null && chrome.pid) {
      const done = new Promise(resolve => chrome.once('exit', resolve));
      chrome.kill();
      await done;
    }
    page.close();
    hub.close();
    fs.rmSync(home, { force: true, recursive: true, maxRetries: 3 });
  }
}
(async () => { for (const mode of ['interactive', 'scheduled']) await proof(mode); })().catch(error => { console.error(error); process.exitCode = 1; });
