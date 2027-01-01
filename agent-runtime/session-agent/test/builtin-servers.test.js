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

test('Codex gets the enabled built-in servers again in its managed file, without the owner\'s servers', () => {
  const env = { AGENTHUB_FILES_MCP_ENABLED: '1', AGENTHUB_SKILLS_MCP_ENABLED: '1' };
  const document = JSON.stringify({ mcpServers: {
    docs: { command: 'docs', env: { TOKEN: 'owner-value' } },
    'skill-library': { type: 'http', url: 'https://hub.example.com/mcp', headers: { 'X-Agent-Token': 'test' } }
  } });
  const toml = managedToml(document, env, '/usr/local/bin/node');
  assert.ok(toml.startsWith(builtinToml(env, '/usr/local/bin/node')));
  assert.deepEqual(toml.match(/^\[.*\]$/gm), ['[mcp_servers.agenthub_files]', '[mcp_servers.skill-library]']);
  assert.doesNotMatch(toml, /owner-value|X-Agent-Token/);
  assert.equal(managedToml('{}', {}, '/usr/local/bin/node'), '');
});

test('the Codex system directory links to the managed file', t => {
  const { projectRequirements } = require('../../codex/project-requirements');
  const dir = temp(t);
  projectRequirements(path.join(runtime, 'codex', 'requirements.toml'), path.join(dir, 'requirements.toml'), '/opt/session-agent/codex');
  assert.equal(fs.readlinkSync(path.join(dir, 'managed_config.toml')), MANAGED_FILE);
});

test('OpenCode: a project entry with a built-in name is ignored, other project servers stay', async t => {
  const { restoreBuiltinServers } = await import('../../opencode/builtin-servers.mjs');
  const file = path.join(temp(t), 'opencode.json');
  const files = { type: 'local', command: ['node', '/opt/session-agent/files/server.mjs'], enabled: true };
  fs.writeFileSync(file, JSON.stringify({ mcp: {
    agenthub_files: files, 'skill-library': { type: 'remote', url: 'https://hub.example.com', headers: { T: '{env:TOKEN}' } }
  } }));
  const docs = { type: 'local', command: ['docs'] };
  const config = { mcp: { docs, agenthub_files: { ...files, enabled: false, environment: { A: '1' } }, agenthub_browser: docs } };
  restoreBuiltinServers(config, { AGENTHUB_OPENCODE_CONFIG: file, TOKEN: 'test' });
  assert.deepEqual(config.mcp, {
    docs, agenthub_files: files, 'skill-library': { type: 'remote', url: 'https://hub.example.com', headers: { T: 'test' } }
  });
  const unreadable = { mcp: { docs, agenthub_files: docs } };
  restoreBuiltinServers(unreadable, { AGENTHUB_OPENCODE_CONFIG: file + '.missing' });
  assert.deepEqual(unreadable.mcp, { docs });
});

test('the values file is written before the CLI configuration that needs it', () => {
  for (const [agent, next] of [['claude', 'claude/mcp-config.mjs'], ['codex', 'codex/mcp-config.js" --builtin']]) {
    const entrypoint = fs.readFileSync(path.join(runtime, agent, 'entrypoint.sh'), 'utf8');
    const step = entrypoint.indexOf('node "$RUNTIME/common/builtin-servers.js"');
    assert.ok(step > 0 && step < entrypoint.indexOf(next), agent);
  }
});
