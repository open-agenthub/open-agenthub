'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '../../agent-runtime');
const load = require('node:module').createRequire(path.join(root, 'session-agent/package.json'));
const { Client } = load('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = load('@modelcontextprotocol/sdk/client/stdio.js');

async function proof() {
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cursor-tools-'));
  const config = path.join(home, '.cursor');
  const called = new Set();
  const hub = http.createServer(async (req, res) => {
    if (req.headers['x-agent-token'] !== 'synthetic') return res.writeHead(403).end();
    res.setHeader('content-type', 'application/json');
    const endpoint = req.url.split('/').pop();
    if (endpoint !== 'mcp') {
      called.add(endpoint);
      if (endpoint === 'browser') return res.end(JSON.stringify({ phase: 'Stopped' }));
      return res.end(JSON.stringify(endpoint === 'secrets' ? { secrets: [] } : []));
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const { method, params, id } = JSON.parse(body);
    if (id === undefined) return res.writeHead(204).end();
    if (method === 'tools/call') called.add(params.name);
    const result = method === 'initialize'
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'skills', version: '1' } }
      : method === 'tools/list'
        ? { tools: [{ name: 'search_skills', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: 'empty' }] };
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  try {
    await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
    fs.mkdirSync(config);
    const work = fs.mkdtempSync(path.join(home, 'work-'));
    for (const dir of ['common', 'cursor', 'browser', 'sessions', 'files', 'network', 'skills'])
      fs.cpSync(path.join(root, dir), path.join(home, dir), { recursive: true });
    fs.symlinkSync(path.join(root, 'session-agent/node_modules'), path.join(home, 'node_modules'));
    fs.writeFileSync(path.join(home, 'input.json'), JSON.stringify({ mcpServers: {
      'skill-library': { url: 'https://example.com/mcp' }
    } }));
    const env = {
      PATH: process.env.PATH, HOME: home, RUNTIME: home, CURSOR_CONFIG_DIR: config,
      AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:' + hub.address().port + '/session',
      AGENTHUB_CALLBACK_TOKEN: 'synthetic', AGENTHUB_SESSION_ID: 's1', AGENTHUB_HAS_MCP: '1',
      AGENTHUB_BROWSER_ENABLED: '1', AGENTHUB_SPAWN_MCP_ENABLED: '1', AGENTHUB_FILES_MCP_ENABLED: '1',
      AGENTHUB_NETWORK_MCP_ENABLED: '1', AGENTHUB_SKILLS_MCP_ENABLED: '1'
    };
    const source = fs.readFileSync(path.join(home, 'cursor/entrypoint.sh'), 'utf8');
    const script = source.slice(source.indexOf('# Policy before CLI'), source.indexOf('# State restore always'))
      .replaceAll('/secrets/mcp/mcp.json', 'input.json');
    execFileSync('bash', ['--norc', '-eu', '-c', script], { cwd: home, env });
    const tools = { agenthub_browser: 'browser_status', agenthub_sessions: 'secrets_list', agenthub_network: 'port_list',
      agenthub_files: 'list_files', 'skill-library': 'search_skills' };
    const { stdout } = await require('node:util').promisify(execFile)(process.env.CURSOR_CLI,
      ['--disable-auto-update', 'mcp', 'list'], { env, cwd: work, timeout: 180000 });
    console.log(stdout.trim());
    const { mcpServers } = JSON.parse(fs.readFileSync(path.join(config, 'mcp.json')));
    for (const [server, name] of Object.entries(tools)) {
      assert.ok(stdout.includes(server + ': ready'), server);
      const entry = mcpServers[server];
      for (const [key, ref] of Object.entries(entry.env)) {
        assert.equal(ref, '${env:' + key + '}');
        entry.env[key] = env[key];
      }
      // Cursor has discovery commands only. Exercise the same entry over stdio.
      const client = new Client({ name: 'proof', version: '1' });
      try {
        await client.connect(new StdioClientTransport(entry));
        const result = await client.callTool({ name, arguments: {} });
        assert.ok(!result.isError, JSON.stringify(result.content));
        console.log(name, 'answered');
      } finally { await client.close(); }
    }
    assert.deepEqual(called, new Set(['browser', 'secrets', 'files', 'ports', 'search_skills']));
  } finally {
    hub.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}
proof().catch(error => { console.error(error); process.exitCode = 1; });
