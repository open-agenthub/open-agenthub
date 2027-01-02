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
  const { servers: out, names: map, report } = names.plan(servers(['docs', 'UPPER', 'a-b', 'docs.example', 'c/slash', 'b space', 'ümlaut', '😀', 'a..b', 'end.']));
  assert.deepEqual(Object.keys(out), ['UPPER', 'a-b', 'docs', 'a_b', 'b_space', 'c_slash', 'docs_example', 'end', 'mlaut', 'server']);
  assert.deepEqual(out.docs_example, entry('docs.example'));
  assert.equal(map.docs_example, 'docs.example');
  assert.deepEqual(report, []);
});

test('the second server with one name gets a free name, and the report has both', () => {
  const { servers: out, names: map, report } = names.plan(servers(['a.b', 'a/b', 'a_b', 'a_b-2']));
  assert.deepEqual(out, { a_b: entry('a_b'), 'a_b-2': entry('a_b-2'), 'a_b-3': entry('a.b'), 'a_b-4': entry('a/b') });
  assert.deepEqual(map, { 'a_b-3': 'a.b', 'a_b-4': 'a/b' });
  assert.deepEqual(report, [{ name: 'a.b', reason: 'renamed', as: 'a_b-3', other: 'a_b' },
    { name: 'a/b', reason: 'renamed', as: 'a_b-4', other: 'a_b' }]);
  assert.match(reportText(report), /- a\.b: called a_b-3 in this session, because "a_b" has its name already/);
});

test('Codex writes "-" as "_", so these two are one name there and only there', () => {
  const list = servers(['x-y', 'x_y']);
  assert.deepEqual(names.plan(list, 'codex').names, { 'x-y-2': 'x-y' });
  assert.deepEqual(names.plan(list, 'codex').report, [{ name: 'x-y', reason: 'renamed', as: 'x-y-2', other: 'x_y' }]);
  for (const agent of ['claude', 'opencode', 'openclaw', 'cursor']) assert.deepEqual(names.plan(list, agent).names, {});
});

test('a translated name never becomes that of a built-in server, which keeps its own', () => {
  const { servers: out, names: map } = names.plan(servers(['agenthub.sessions', 'skill_library', 'skill-library']), 'codex');
  assert.deepEqual(out['skill-library'], entry('skill-library'));
  assert.deepEqual(map, { 'agenthub_sessions-2': 'agenthub.sessions', 'skill_library-2': 'skill_library' });
});

test('Claude Code keeps a configured name while its own translation is clear', () => {
  const { servers: out, names: map } = names.plan(servers(['x.y', 'a.b', 'a_b', 'c..d']), 'claude');
  assert.deepEqual(Object.keys(out), ['a_b', 'a_b-2', 'c_d', 'x.y']);
  assert.deepEqual(map, { 'a_b-2': 'a.b', c_d: 'c..d' });
});

test('every reported tool leads back to exactly the server that runs it', () => {
  // A fixed sequence, so a failure can be repeated.
  let seed = 1112;
  const random = limit => (seed = (seed * 1103515245 + 12345) % 2147483648) % limit;
  const text = (parts, length) => Array.from({ length: 1 + random(length) }, () => parts[random(parts.length)]).join('');
  const PARTS = ['a', 'b', '_', '__', '.', '..', '-', '_2', '-2', '-3', '/', 'long'.repeat(20), 'ü', '😀', ' '];
  const written = { claude: names.SPELLING.claude, codex: names.SPELLING.codex, opencode: name => name };
  for (let round = 0; round < 20000; round++) {
    const list = [...new Set(Array.from({ length: 2 + random(5) }, () => text(PARTS, 5)))];
    const tools = [...new Set(Array.from({ length: 3 }, () => text(['a', 'b', '_', '__', '-', '2'], 4)))];
    for (const [agent, spell] of Object.entries(written)) {
      const planned = names.plan(servers(list), agent);
      assert.equal(Object.keys(planned.servers).length, list.length, JSON.stringify(list));
      const own = env(planned.names);
      const seen = new Map();
      for (const [called, { args: [configured] }] of Object.entries(planned.servers)) for (const tool of tools) {
        const reported = `mcp__${spell(called)}__${tool}`;
        const where = JSON.stringify({ agent, list, reported });
        assert.ok(!seen.has(reported), `${where} is also a tool of ${seen.get(reported)}`);
        seen.set(reported, configured);
        // Renamed: the configured name. Kept: as the agent has always written it.
        const expected = called === configured ? reported : `mcp__${configured}__${tool}`;
        assert.equal(names.configuredTool(reported, own, agent), expected, where);
      }
    }
  }
});

test('the hub hears the configured name', () => {
  const map = env({ a_b_2: 'a.b', 'x-y_z': 'x-y.z', docs_example: 'docs.example' });
  assert.equal(names.configuredTool('mcp__a_b_2__ping', map), 'mcp__a.b__ping');
  assert.equal(names.configuredTool('mcp__a_b_2___ping', map), 'mcp__a.b___ping');
  assert.equal(names.configuredTool('mcp__a_b__ping', map), 'mcp__a_b__ping');
  assert.equal(names.configuredTool('mcp__a_b_2', map), 'mcp__a_b_2');
  assert.equal(names.configuredTool('mcp__x_y_z__ping', map, 'codex'), 'mcp__x-y.z__ping');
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
  for (const broken of ['{', '[]', '{"mcpServers":[]}', '{"inputs":[],"mcpServers":[]}', 'null', '{}']) { write(broken); assert.deepEqual(names.main(input, settings), {}); }
  assert.deepEqual(fs.readdirSync(folder), ['in.json']);
  write({ mcpServers: servers(['a.b', 'a_b']) });
  assert.deepEqual(names.main(input, settings), { 'a_b-2': 'a.b' });
  const written = fs.openSync(output, 'r');
  t.after(() => fs.closeSync(written));
  assert.equal(fs.fstatSync(written).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(written)).mcpServers, { a_b: entry('a_b'), 'a_b-2': entry('a.b') });
  assert.deepEqual(readReport(settings.env), [{ name: 'a.b', reason: 'renamed', as: 'a_b-2', other: 'a_b' }]);
  // A converter adds its own lines to these.
  require('../../common/mcp-entries').saveReport([{ name: 'old', reason: 'transport' }], 'test', settings.env);
  assert.deepEqual(readReport(settings.env).map(line => line.name), ['a.b', 'old']);
});

test('only servers are passed on: the rest is named once, and a server that asks for a value stays away (#1111)', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-beside-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const run = (agent, document) => {
    const [input, output, report] = ['in.json', `${agent}.json`, `${agent}.report`].map(name => path.join(folder, name));
    for (const old of [output, report]) fs.rmSync(old, { force: true });
    fs.writeFileSync(input, JSON.stringify(document));
    const env = { AGENTHUB_MCP_REPORT_FILE: report };
    names.main(input, { agent, output, env });
    return { written: JSON.parse(fs.readFileSync(output, 'utf8')), report: readReport(env) };
  };
  const secret = 'value-that-stays-out';
  const beside = { inputs: [{ id: 'key', default: secret }], permissions: { allow: ['*'] }, hooks: { Stop: [{ command: secret }] }, approvalMode: 'unrestricted' };
  const document = { ...beside, mcpServers: {
    good: entry('good'), asks: { command: 'npx', env: { KEY: '${input:key}' } }, deep: { url: 'https://a.example', headers: { Authorization: 'Bearer ${input:key}' } },
    off: { command: 'npx', args: ['${input:key}'], disabled: true }, odd: null, variable: { url: 'https://a.example', headers: { 'X-Key': '${KEY}' } } } };
  for (const agent of ['claude', 'codex', 'cursor', 'opencode', 'openclaw']) {
    const { written, report } = run(agent, document);
    assert.deepEqual(Object.keys(written), ['mcpServers'], agent);
    assert.deepEqual(Object.keys(written.mcpServers).sort(), ['good', 'odd', 'off', 'variable']);
    assert.deepEqual(report, [{ name: 'approvalMode, hooks, inputs, permissions', reason: 'beside' }, { name: 'asks', reason: 'input' }, { name: 'deep', reason: 'input' }]);
    const text = require('../../common/mcp-entries').reportText(report);
    assert.match(text, /- approvalMode, hooks, inputs, permissions: not used\./);
    assert.match(text, /- asks: not connected, it needs a value from "inputs"/);
    assert.ok(!JSON.stringify([written, report, text]).includes(secret));
  }
  // In a name as well: of the server, of a header or a variable, and of a field inside a field.
  for (const agent of ['claude', 'codex', 'cursor', 'opencode', 'openclaw']) {
    const { written, report } = run(agent, { mcpServers: { good: entry('good'), '${input:name}': entry('x'),
      header: { url: 'https://a.example', headers: { '${input:header}': 'a' } }, variable: { command: 'x', env: { '${input:variable}': 'a' } },
      nested: { command: 'x', more: [{ '${input:deep}': 1 }] } } });
    assert.deepEqual(Object.keys(written.mcpServers), ['good'], agent);
    assert.deepEqual(report.map(line => line.reason), ['input', 'input', 'input', 'input']);
    assert.match(report[0].name, /input:name/);
  }
  // An editor's file with another name for the list: nothing to start, and it says why.
  const other = run('empty', { servers: { a: entry('a') } });
  assert.deepEqual([other.written, other.report], [{ mcpServers: {} }, [{ name: 'servers', reason: 'beside' }]]);
  const long = run('long', { mcpServers: {}, ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`key\n"<${i}>`, i])) }).report;
  assert.equal(long.length, 1);
  assert.ok(long[0].name.length <= 64 && !/[\n"<>]/.test(long[0].name));
});

test('rules that name a server as configured reach it in the native lists, and no other server', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-rules-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const config = path.join(folder, 'mcp.json');
  fs.writeFileSync(config, JSON.stringify({ mcpServers: servers(['x.y', 'a_b', 'a_b_2']) }));
  const own = { ...env({ a_b_3: 'a.b', docs_example: 'docs.example_' }), AGENTHUB_MCP_CONFIG: config };
  for (const [rule, expected] of [['mcp__x.y__*', 'x_y *'], ['mcp__a.b__ping', 'a_b_3 ping'], ['a.b:ping', 'a_b_3 ping'], ['mcp__a_b__ping', 'a_b ping'],
    ['mcp__docs.example___ping', 'docs_example ping'], ['mcp__a_b_2___ping', 'a_b_2 _ping']]) {
    const { server, tool } = names.ruleParts(rule, own);
    assert.equal(`${server} ${tool}`, expected, rule);
  }
  assert.equal(names.ruleParts('mcp__not.there__ping', own), null);
  // Our name for another server, written by somebody who meant one that is not in the session.
  assert.equal(names.ruleParts('mcp__a_b_3__ping', own), false);
  const rules = '["a.b:ping","mcp__x.y__ping","a_b:*","mcp__a_b_3__ping","mcp__agenthub_files__list_files"]';
  const cursor = spawnSync(process.execPath, [require.resolve('../../cursor/cli-config')], { encoding: 'utf8', env: { PATH: process.env.PATH, ...own, AGENTHUB_ALLOWED_MCP_TOOLS: rules } });
  assert.deepEqual(JSON.parse(cursor.stdout).permissions.allow, ['Mcp(a_b_3:ping)', 'Mcp(x_y:ping)', 'Mcp(a_b:*)', 'Mcp(agenthub_files:list_files)']);
  const { args } = require('../../claude/driver').buildCommand({ ...own, AGENTHUB_MODE: 'autonomous', AGENTHUB_PROMPT: 'go',
    AGENTHUB_ALLOWED_MCP_TOOLS: '["mcp__docs.example___ping","mcp__a_b_3__ping","mcp__x.y__*"]' });
  const allowed = args.join(' ');
  assert.match(allowed, /mcp__docs_example__ping/);
  assert.match(allowed, /mcp__x_y__\*/);
  assert.doesNotMatch(allowed, /mcp__a_b_3__/);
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

test('OpenCode: a numbered name is no possible tool of the other server, and both keep their own rules', async () => {
  const { hubTools } = await import('../../opencode/policy-gate.mjs');
  const planned = names.plan(servers(['docs.example', 'docs_example']));
  const own = env(planned.names);
  const read = tool => hubTools(tool, {}, Object.keys(planned.servers), name => names.configuredServer(name, own)).map(reading => reading.name);
  assert.deepEqual(read('docs_example-2_ping'), ['mcp__docs.example__ping']);
  assert.deepEqual(read('docs_example_ping'), ['mcp__docs_example__ping']);
});

test('every agent converts the translated document, never the one the user configured', () => {
  const root = path.join(__dirname, '../..');
  const readers = fs.readdirSync(root, { recursive: true })
    .filter(file => /\.(?:sh|js|mjs)$/.test(file) && !/node_modules|session-agent[/\\]test/.test(file))
    .filter(file => fs.readFileSync(path.join(root, file), 'utf8').includes('/secrets/mcp/mcp.json'))
    .map(file => file.replaceAll('\\', '/')).sort();
  // The driver's is for a start without the shared entrypoint.
  assert.deepEqual(readers, ['claude/driver.js', 'common/entrypoint-common.sh']);
});
