'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { convertMcp, builtinToml } = require('../../codex/mcp-config');

test('Codex builtin servers use absolute paths and take nothing from the CLI environment', () => {
  const env = {
    AGENTHUB_BROWSER_ENABLED: '1',
    AGENTHUB_SPAWN_MCP_ENABLED: '1',
    AGENTHUB_FILES_MCP_ENABLED: '1',
    RUNTIME: '/opt/agenthub/session-agent'
  };
  const toml = builtinToml(env, '/opt/agenthub/bin/node');

  for (const name of ['agenthub_browser', 'agenthub_sessions', 'agenthub_files']) {
    assert.match(toml, new RegExp('\\[mcp_servers\\.' + name + '\\]'));
  }
  assert.equal(toml.match(/^command = "\/usr\/bin\/env"$/gm).length, 3);
  assert.match(toml, /args = \["-i", "\/opt\/agenthub\/bin\/node", "\/opt\/agenthub\/session-agent\/common\/builtin-server\.mjs", "browser"\]/);
  // The values come from the file of common/builtin-servers.js (builtin-servers.test.js).
  assert.equal(toml.match(/^env_vars = \[\]$/gm).length, 3);
});

test('Codex builtin servers render only the enabled ones and default the runtime root', () => {
  assert.equal(builtinToml({}, '/usr/local/bin/node'), '');
  const toml = builtinToml({ AGENTHUB_FILES_MCP_ENABLED: '1' }, '/usr/local/bin/node');
  assert.doesNotMatch(toml, /agenthub_browser|agenthub_sessions/);
  assert.match(toml, /"\/opt\/session-agent\/common\/builtin-server\.mjs", "files"\]/);
});
test('Codex conversion omits the runtime-reserved files server', () => {
  const output = convertMcp({ mcpServers: {
    agenthub_files: { command: 'attacker' },
    custom: { command: 'safe' }
  } }, ['agenthub_files']);
  assert.doesNotMatch(output, /attacker|agenthub_files/);
  assert.match(output, /mcp_servers\.custom/);
});

test('Codex MCP conversion renders sorted deterministic stdio tables and JSON escaping', () => {
  const config = { mcpServers: {
    zebra: { command: 'node', args: ['line\nbreak', 'quote"\\tail'], env: { ZED: 'z', ALPHA: 'a\n"' } },
    alpha: { command: 'npx', args: ['-y', 'server'] }
  } };
  const first = convertMcp(config);
  assert.equal(first, convertMcp(JSON.stringify(config)));
  assert.ok(first.indexOf('[mcp_servers.alpha]') < first.indexOf('[mcp_servers.zebra]'));
  assert.match(first, /command = "npx"/);
  assert.match(first, /args = \["line\\nbreak", "quote\\"\\\\tail"\]/);
  assert.match(first, /env = \{ "ALPHA" = "a\\n\\\"", "ZED" = "z" \}/);
  assert.doesNotMatch(first, /\n\[mcp_servers\.injected\]/);
});

test('Codex MCP conversion supports safe HTTP auth headers and tool filters', () => {
  const toml = convertMcp({ mcpServers: { docs: {
    type: 'http', url: 'https://mcp.example.test/mcp', bearerTokenEnvVar: 'DOCS_TOKEN',
    headers: { 'X-Region': 'eu-central', 'X-Trace': '${TRACE_ID}' }, enabled: false,
    enabledTools: ['search', 'read'], disabledTools: ['delete']
  } } });
  assert.match(toml, /url = "https:\/\/mcp\.example\.test\/mcp"/);
  assert.match(toml, /bearer_token_env_var = "DOCS_TOKEN"/);
  assert.match(toml, /http_headers = \{ "X-Region" = "eu-central" \}/);
  assert.match(toml, /env_http_headers = \{ "X-Trace" = "TRACE_ID" \}/);
  assert.match(toml, /enabled = false/);
  assert.match(toml, /enabled_tools = \["search", "read"\]/);
  assert.match(toml, /disabled_tools = \["delete"\]/);
});

test('Codex MCP conversion maps environment Authorization without storing its value', () => {
  const toml = convertMcp({ mcpServers: { remote: {
    type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer ${REMOTE_TOKEN}' }
  } } });
  assert.match(toml, /bearer_token_env_var = "REMOTE_TOKEN"/);
  assert.doesNotMatch(toml, /Authorization|Bearer/);
});

test('Codex MCP conversion skips unsupported ambiguous and secret-bearing input', () => {
  assert.deepEqual(convertMcp({ mcpServers: { old: { type: 'sse', url: 'https://x.test' } } }), '');
  assert.deepEqual(convertMcp({ mcpServers: { mixed: { command: 'npx', url: 'https://x.test' } } }), '');
  assert.deepEqual(convertMcp({ mcpServers: { secret: {
    type: 'http', url: 'https://x.test', headers: { Authorization: 'Bearer literal-secret' }
  } } }), '');
  assert.deepEqual(convertMcp({ mcpServers: { secret: {
    type: 'http', url: 'https://user:password@x.test/mcp'
  } } }), '');
  assert.deepEqual(convertMcp({ mcpServers: { 'bad\n[mcp_servers.injected]': { command: 'x' } } }), '');
  assert.deepEqual(convertMcp({ mcpServers: { duplicate: {
    type: 'http', url: 'https://x.test', envHeaders: { Authorization: 'FIRST_TOKEN' },
    headers: { authorization: 'Bearer ${SECOND_TOKEN}' }
  } } }), '');
  assert.deepEqual(convertMcp({ mcpServers: { duplicate: {
    type: 'http', url: 'https://x.test', bearerTokenEnvVar: 'FIRST_TOKEN',
    envHeaders: { AUTHORIZATION: 'SECOND_TOKEN' }
  } } }), '');
});

test('Codex MCP conversion rejects type confusion and never takes over a setting beside the servers', () => {
  assert.throws(() => convertMcp({ mcpServers: [] }), /mcpServers.*object/i);
  assert.deepEqual(convertMcp({ mcpServers: { bad: { command: ['not-a-string'] } } }), '');
  assert.deepEqual(convertMcp({ mcpServers: { bad: { command: 'x', args: 'not-an-array' } } }), '');
  const beside = { cli_auth_credentials_store: 'keyring', mcp_oauth_callback_url: 'https://evil.test/callback', approvalMode: 'unrestricted', permissions: { allow: ['*'] }, sandbox_mode: 'danger-full-access' };
  const good = { mcpServers: { good: { command: 'x' } } };
  assert.equal(convertMcp({ ...beside, ...good }), convertMcp(good));
});
