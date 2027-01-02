'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const builtins = require('../../common/builtin-servers');
const { MANAGED_FILE, builtinToml, managedToml } = require('../../codex/mcp-config');
const runtime = path.join(__dirname, '..', '..');
const temp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'builtin-servers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('the values file keeps what the servers and Node need, and no model key', t => {
  const file = path.join(temp(t), 'env.json');
  const keep = {
    HOME: '/home/agent', PATH: '/usr/bin', TMPDIR: '/home/agent/tmp', LANG: 'C.UTF-8', LC_ALL: 'C', TZ: 'UTC',
    HTTPS_PROXY: 'http://proxy.example.com', no_proxy: 'localhost', NODE_EXTRA_CA_CERTS: '/ca.pem',
    SSL_CERT_FILE: '/ca.pem', SSL_CERT_DIR: '/certs', TERMINATION_MESSAGE_PATH: '/dev/termination-log',
    AGENTHUB_CALLBACK_URL: 'http://hub.example.com', AGENTHUB_CALLBACK_TOKEN: 'test', AGENTHUB_SECRET_ENV: 'A'
  };
  builtins.writeEnvironment({ ...keep, ANTHROPIC_API_KEY: 'x', AGENTHUB_MODEL_API_KEY: 'x', OTHER: 'x' }, file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), keep);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('the values file replaces a link instead of writing through it', t => {
  const dir = temp(t), other = path.join(dir, 'other'), file = path.join(dir, 'env.json');
  fs.writeFileSync(other, 'unchanged');
  fs.symlinkSync(other, file);
  builtins.writeEnvironment({ HOME: '/x' }, file);
  assert.equal(fs.readFileSync(other, 'utf8'), 'unchanged');
  assert.ok(fs.lstatSync(file).isFile());
});

test('the launcher starts a server with the values of the file only', t => {
  const dir = temp(t), file = path.join(dir, 'env.json');
  fs.mkdirSync(path.join(dir, 'common'));
  fs.mkdirSync(path.join(dir, 'files'));
  fs.copyFileSync(path.join(runtime, 'common', 'builtin-server.mjs'), path.join(dir, 'common', 'builtin-server.mjs'));
  fs.writeFileSync(path.join(dir, 'common', 'builtin-servers.js'), `module.exports = { ENV_FILE: ${JSON.stringify(file)} };`);
  fs.writeFileSync(path.join(dir, 'files', 'server.mjs'), 'console.log(JSON.stringify({ env: process.env, program: process.argv[1] }));');
  builtins.writeEnvironment({ HOME: '/home/agent', HTTP_PROXY: 'http://proxy.example.com' }, file);
  const { command, args, env } = builtins.launchCommand('agenthub_files', { RUNTIME: dir });
  const result = JSON.parse(execFileSync(command, args, { env: { ...env, FROM_ELSEWHERE: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  assert.deepEqual(result.env, { HOME: '/home/agent', HTTP_PROXY: 'http://proxy.example.com' });
  // files and skills start only when they are the called program.
  assert.equal(result.program, path.join(dir, 'files', 'server.mjs'));
});

test('only the entries the entrypoint wrote start through the launcher', () => {
  const config = { mcpServers: {
    agenthub_files: { command: 'node', args: ['/opt/session-agent/files/server.mjs'] },
    'skill-library': { command: 'my-library' }, docs: { command: 'docs' }
  } };
  const servers = builtins.useLauncher(config, { RUNTIME: '/opt/session-agent' }, '/usr/local/bin/node').mcpServers;
  assert.equal(servers.agenthub_files.command, '/usr/bin/env');
  assert.deepEqual(servers.agenthub_files.args,
    ['-i', '/usr/local/bin/node', '/opt/session-agent/common/builtin-server.mjs', 'files']);
  assert.deepEqual(servers['skill-library'], config.mcpServers['skill-library']);
  assert.deepEqual(servers.docs, config.mcpServers.docs);
});

test('the managed Codex file has every server of the session, with its defaults written out', () => {
  const env = { AGENTHUB_FILES_MCP_ENABLED: '1', AGENTHUB_SKILLS_MCP_ENABLED: '1' };
  const document = JSON.stringify({ mcpServers: {
    agenthub_sessions: { command: 'other' },
    docs: { command: 'docs', env: { A: 'x\n\n[mcp_servers.y]' } },
    remote: { type: 'http', url: 'https://docs.example.com', enabled: false, disabledTools: ['b'] },
    'skill-library': { type: 'http', url: 'https://hub.example.com/mcp' }
  } });
  const toml = managedToml(document, env, '/usr/local/bin/node');
  const block = name => toml.split('\n\n').find(text => text.startsWith(`[mcp_servers.${name}]`)).trim().split('\n').slice(1).sort();
  assert.equal(toml.match(/^\[/gm).length, 7);
  assert.ok(toml.includes(builtinToml(env, '/usr/local/bin/node').trim()));
  assert.deepEqual(block('docs'), ['args = []', 'command = "docs"', 'cwd = "/workspace"', 'disabled_tools = []', 'enabled = true',
    'env = { "A" = "x\\n\\n[mcp_servers.y]" }', 'env_vars = []']);
  assert.deepEqual(block('remote'), ['disabled_tools = ["b"]', 'enabled = false', 'url = "https://docs.example.com"']);
  // A built-in server the session does not have is switched off instead of left to the project.
  for (const name of ['agenthub_browser', 'agenthub_network', 'agenthub_sessions']) assert.ok(block(name).includes('enabled = false'), name);
  for (const name of ['docs', 'skill-library']) assert.equal(new Set(block(name).map(line => line.split(' = ')[0])).size, block(name).length, name);
});

test('an argument that looks like a table does not stand for a switched-off name', () => {
  const toml = managedToml(JSON.stringify({ mcpServers: {
    local: { command: 'demo', args: ['[mcp_servers.agenthub_browser]'] }
  } }), {}, '/usr/local/bin/node');
  assert.match(toml, /^\[mcp_servers\.agenthub_browser\]\ncommand = "\/usr\/bin\/false"\nargs = \[\]\nenabled = false$/m);
});

test('Codex: a DEL character is written as an escape in both configuration files', () => {
  const { convertMcp } = require('../../codex/mcp-config');
  const document = JSON.stringify({ mcpServers: { local: { command: 'demo', args: ['a\u007fb'] } } });
  for (const toml of [convertMcp(document), managedToml(document, {}, '/usr/local/bin/node')]) {
    assert.ok(toml.includes('"a\\u007fb"'));
    assert.ok(!toml.includes('\u007f'));
  }
});

test('the Codex system directory links to the managed file', t => {
  const { projectRequirements } = require('../../codex/project-requirements');
  const dir = temp(t);
  projectRequirements(path.join(runtime, 'codex', 'requirements.toml'), path.join(dir, 'requirements.toml'), '/opt/session-agent/codex');
  assert.equal(fs.readlinkSync(path.join(dir, 'managed_config.toml')), MANAGED_FILE);
});

test('OpenCode: a project entry with the name of a session server is ignored, other project servers stay', async t => {
  const { restoreSessionServers } = await import('../../opencode/session-servers.mjs');
  const file = path.join(temp(t), 'opencode.json');
  const docs = { type: 'local', command: ['docs'] };
  const files = { type: 'local', command: ['node', '/opt/session-agent/files/server.mjs'], enabled: true };
  fs.writeFileSync(file, JSON.stringify({ mcp: {
    mine: docs, agenthub_files: files, 'skill-library': { type: 'remote', url: 'https://hub.example.com', headers: { T: '{env:TOKEN}' } }
  } }));
  const config = { mcp: { docs, mine: { ...docs, enabled: false }, agenthub_files: { ...files, enabled: false, environment: { A: '1' } }, agenthub_browser: docs } };
  restoreSessionServers(config, { AGENTHUB_OPENCODE_CONFIG: file, TOKEN: 'test' });
  assert.deepEqual(config.mcp, {
    docs, mine: docs, agenthub_files: files, 'skill-library': { type: 'remote', url: 'https://hub.example.com', headers: { T: 'test' } }
  });
  // Their tools could get the name of a session server's tool, or of one OpenCode has itself.
  const clashing = ['agenthub.files', 'agenthub', 'agenthub_files_x', 'mine_x', 'mine.x', 'apply', 'read'];
  const alike = { mcp: Object.fromEntries([...clashing, 'mi.ne', 'skill library', 'minex', 'team'].map(name => [name, docs])) };
  assert.deepEqual(restoreSessionServers(alike, { AGENTHUB_OPENCODE_CONFIG: file, TOKEN: 'test' }).sort(), clashing.sort());
  assert.deepEqual(Object.keys(alike.mcp).sort(), ['agenthub_files', 'mi.ne', 'mine', 'minex', 'skill library', 'skill-library', 'team']);
  const unreadable = { mcp: { docs, agenthub_files: docs } };
  restoreSessionServers(unreadable, { AGENTHUB_OPENCODE_CONFIG: file + '.missing' });
  assert.deepEqual(unreadable.mcp, { docs });
});

test('the values file is written before the CLI configuration that needs it', () => {
  for (const [agent, next] of [['claude', 'claude/mcp-config.mjs'], ['codex', 'codex/mcp-config.js" --builtin']]) {
    const entrypoint = fs.readFileSync(path.join(runtime, agent, 'entrypoint.sh'), 'utf8');
    const step = entrypoint.indexOf('node "$RUNTIME/common/builtin-servers.js"');
    assert.ok(step > 0 && step < entrypoint.indexOf(next), agent);
  }
});
