'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const names = require('../../common/mcp-names');
const { readReport, reportText } = require('../../common/mcp-entries');

const entry = id => ({ command: 'node', args: [id] });
const servers = list => Object.fromEntries(list.map(name => [name, entry(name)]));
const env = map => ({ AGENTHUB_MCP_NAMES: JSON.stringify(map) });

test('a name no agent has to change stays, every other one is translated', () => {
  const { servers: out, names: map, report } = names.plan(servers(['docs', 'UPPER', 'a-b', 'docs.example', 'c/slash', 'b space', 'ümlaut', '😀']));
  assert.deepEqual(Object.keys(out), ['docs', 'UPPER', 'a-b', 'b_space', 'c_slash', 'docs_example', '_mlaut', '_']);
  assert.deepEqual(out.docs_example, entry('docs.example'));
  assert.equal(map.docs_example, 'docs.example');
  assert.deepEqual(report, []);
});

test('the second server with one name gets a free name, and the report has both', () => {
  const { servers: out, names: map, report } = names.plan(servers(['a.b', 'a/b', 'a_b', 'a_b_2']));
  assert.deepEqual(out, { a_b: entry('a_b'), a_b_2: entry('a_b_2'), a_b_3: entry('a.b'), a_b_4: entry('a/b') });
  assert.deepEqual(map, { a_b_3: 'a.b', a_b_4: 'a/b' });
  assert.deepEqual(report, [{ name: 'a.b', reason: 'renamed', as: 'a_b_3', other: 'a_b' },
    { name: 'a/b', reason: 'renamed', as: 'a_b_4', other: 'a_b' }]);
  assert.match(reportText(report), /- a\.b: called a_b_3 in this session, because "a_b" has its name already/);
});

test('a translated name never becomes that of a built-in server', () => {
  const { servers: out } = names.plan(servers(['agenthub.sessions', 'skill.library']));
  assert.deepEqual(Object.keys(out), ['agenthub_sessions_2', 'skill_library']);
});

test('odd names do not get lost in the objects that carry them', () => {
  const { servers: out, names: map } = names.plan(JSON.parse('{"..proto..":{"command":"x"},"constructor":{"command":"y"}}'));
  assert.ok(Object.hasOwn(out, '__proto__') && Object.hasOwn(map, '__proto__') && Object.hasOwn(out, 'constructor'));
  assert.equal(names.configuredTool('mcp____proto____ping', env(map)), 'mcp__..proto..__ping');
  assert.equal(names.configuredServer('__proto__', { AGENTHUB_MCP_NAMES: JSON.stringify(map) }), '..proto..');
});

test('Claude Code keeps a configured name until two servers would be called the same', () => {
  const { servers: out, names: map } = names.plan(servers(['x.y', 'a.b', 'a_b']), true);
  assert.deepEqual(Object.keys(out), ['a_b', 'a_b_2', 'x.y']);
  assert.deepEqual(map, { a_b_2: 'a.b' });
});

test('the hub hears the configured name', () => {
  const map = env({ a_b_2: 'a.b', 'x-y_z': 'x-y.z', docs_example: 'docs.example' });
  assert.equal(names.configuredTool('mcp__a_b_2__ping', map), 'mcp__a.b__ping');
  assert.equal(names.configuredTool('mcp__a_b__ping', map), 'mcp__a_b__ping');
  assert.equal(names.configuredTool('mcp__a_b_2', map), 'mcp__a_b_2');
  assert.equal(names.configuredTool('mcp__x_y_z__ping', map, name => name.replaceAll('-', '_')), 'mcp__x-y.z__ping');
  assert.equal(names.configuredTool('Bash', map), 'Bash');
  assert.equal(names.configuredServer('docs_example', map), 'docs.example');
  assert.equal(names.configuredTool('mcp__a__b', { AGENTHUB_MCP_NAMES: 'broken' }), 'mcp__a__b');
});

test('the step writes a new document only when a name changes, and never the one it read', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-names-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const [input, output] = ['in.json', 'out.json'].map(name => path.join(folder, name));
  const settings = { output, env: { AGENTHUB_MCP_REPORT_FILE: path.join(folder, 'report.json') } };
  const write = value => fs.writeFileSync(input, typeof value === 'string' ? value : JSON.stringify(value));
  write({ mcpServers: servers(['docs']) });
  assert.deepEqual(names.main(input, settings), {});
  for (const broken of ['{', '[]', '{"mcpServers":[]}', '{}']) { write(broken); assert.deepEqual(names.main(input, settings), {}); }
  assert.equal(fs.existsSync(output), false);
  write({ mcpServers: servers(['a.b', 'a_b']) });
  assert.deepEqual(names.main(input, settings), { a_b_2: 'a.b' });
  assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(output)).mcpServers, { a_b: entry('a_b'), a_b_2: entry('a.b') });
  assert.deepEqual(readReport(settings.env), [{ name: 'a.b', reason: 'renamed', as: 'a_b_2', other: 'a_b' }]);
  // A converter adds its own lines to these.
  require('../../common/mcp-entries').saveReport([{ name: 'old', reason: 'transport' }], 'test', settings.env);
  assert.deepEqual(readReport(settings.env).map(line => line.name), ['a.b', 'old']);
});

test('rules that name a server as configured reach it in the native lists, and no other server', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-rules-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const config = path.join(folder, 'mcp.json');
  fs.writeFileSync(config, JSON.stringify({ mcpServers: servers(['x.y', 'a_b', 'a_b_2']) }));
  const own = { ...env({ a_b_2: 'a.b' }), AGENTHUB_MCP_CONFIG: config };
  assert.deepEqual(['x.y', 'a.b', 'a_b', 'not.there'].map(name => names.givenServer(name, own)), ['x_y', 'a_b_2', 'a_b', 'not.there']);
  const cursor = spawnSync(process.execPath, [require.resolve('../../cursor/cli-config')], { encoding: 'utf8',
    env: { PATH: process.env.PATH, ...own, AGENTHUB_ALLOWED_MCP_TOOLS: '["a.b:ping","a_b:*","mcp__agenthub_files__list_files"]' } });
  assert.deepEqual(JSON.parse(cursor.stdout).permissions.allow, ['Mcp(a_b_2:ping)', 'Mcp(a_b:*)', 'Mcp(agenthub_files:list_files)']);
});

test('the hooks of Claude Code, Codex and OpenCode name a server as it is configured', async () => {
  const http = require('node:http');
  const seen = [];
  const hub = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => body += chunk).on('end', () => {
      seen.push([request.url, JSON.parse(body || '{}')]);
      response.end('{"decision":"deny","restricted":true}');
    });
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  try {
    const own = { PATH: process.env.PATH, HOME: os.tmpdir(), TMPDIR: os.tmpdir(), ...env({ a_b_2: 'a.b' }),
      AGENTHUB_CALLBACK_URL: `http://127.0.0.1:${hub.address().port}`, AGENTHUB_CALLBACK_TOKEN: 'synthetic', AGENTHUB_MODE: 'autonomous' };
    const { spawn } = require('node:child_process');
    const run = (command, args, payload) => new Promise(resolve => {
      const child = spawn(command, args, { env: own, stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('close', resolve);
      child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_input: {}, ...payload }));
    });
    const claude = [path.join(__dirname, '../../claude/hooks/mcp-policy-hook.sh')];
    const codex = [path.join(__dirname, '../../codex/policy-hook.js')];
    await run('bash', claude, { tool_name: 'mcp__a_b_2__ping' });
    await run('bash', claude, { tool_name: 'ReadMcpResourceTool', tool_input: { server: 'a_b_2' } });
    await run(process.execPath, codex, { tool_name: 'mcp__a_b_2__ping' });
    await run(process.execPath, codex, { tool_name: 'read_mcp_resource', tool_input: { server: 'a_b_2', uri: 'x' } });
    const { createGate } = await import('../../opencode/policy-gate.mjs');
    const gate = createGate({ env: own, servers: ['a_b_2', 'a_b'] });
    gate.stop?.();
    await assert.rejects((gate.gate || gate)('a_b_2_ping', {}));
    await assert.rejects((gate.gate || gate)('read_mcp_resource', { server: 'a_b_2', uri: 'x' }));
    assert.deepEqual(seen.map(([, body]) => [body.tool, body.server || body.input?.server || '']), [
      ['mcp__a.b__ping', ''], ['ReadMcpResourceTool', 'a.b'],
      ['mcp__a.b__ping', ''], ['read_mcp_resource', 'a.b'],
      ['mcp__a.b__ping', ''], ['read_mcp_resource', 'a.b']
    ]);
  } finally { hub.close(); hub.closeAllConnections(); }
});
