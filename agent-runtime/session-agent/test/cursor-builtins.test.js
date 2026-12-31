'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const runtime = path.resolve(__dirname, '../..');
const base = ['AGENTHUB_CALLBACK_URL', 'AGENTHUB_CALLBACK_TOKEN'];
const expected = {
  agenthub_sessions: [...base, 'AGENTHUB_SESSION_ID', 'AGENTHUB_SECRET_ENV', 'AGENTHUB_CONTAINERS_ENABLED', 'AGENTHUB_SECRETS_DIR', 'HOME'],
  agenthub_network: base,
  agenthub_files: [...base, 'RUNTIME', 'AGENTHUB_WORKDIR', 'AGENTHUB_FILE_ROOT'],
  'skill-library': base
};

function configure(t, servers, env) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cursor-tools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }));
  execFileSync(process.execPath, [path.join(runtime, 'cursor/builtins.mjs'), file], {
    env: { RUNTIME: runtime, AGENTHUB_SKILLS_MCP_ENABLED: '1', ...env }
  });
  return JSON.parse(fs.readFileSync(file)).mcpServers;
}

test('Cursor built-in servers receive the references they use', t => {
  const values = Object.fromEntries(Object.values(expected).flat().map(key => [key, 'synthetic']));
  const servers = configure(t, { 'skill-library': { url: 'https://example.com/mcp' } }, {
    ...values, RUNTIME: runtime, AGENTHUB_FILES_MCP_ENABLED: '1', AGENTHUB_NETWORK_MCP_ENABLED: '1',
    AGENTHUB_SPAWN_MCP_ENABLED: '1'
  });
  for (const [name, keys] of Object.entries(expected)) {
    assert.deepEqual(servers[name].env, Object.fromEntries(keys.map(key => [key, '${env:' + key + '}'])));
  }
});

test('Cursor keeps custom entries and omits unset optional variables', t => {
  const custom = { command: 'node', args: ['custom.js'], env: { SAMPLE: 'value' } };
  const servers = configure(t, { 'skill-library': custom, example: custom }, {
    AGENTHUB_FILES_MCP_ENABLED: '1', AGENTHUB_CALLBACK_URL: 'https://example.com', AGENTHUB_CALLBACK_TOKEN: 'synthetic'
  });
  assert.deepEqual(servers['skill-library'], custom);
  assert.deepEqual(servers.example, custom);
  assert.deepEqual(Object.keys(servers.agenthub_files.env), [...base, 'RUNTIME']);
  assert.equal(servers.agenthub_sessions, undefined);
  assert.equal(servers.agenthub_network, undefined);
});
