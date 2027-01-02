'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { capabilityBlock } = require('../../common/platform-capabilities');
const { buildCommand } = require('../../cursor/driver');
const { writeCliConfig } = require('../../cursor/cli-config');

const root = path.resolve(__dirname, '../..');
const shell = fs.readFileSync(path.join(root, 'cursor/entrypoint.sh'), 'utf8');
// Run the actual registration after policy, without restoring state or starting a login.
const registration = shell.slice(shell.indexOf('# Always omit'), shell.indexOf('# State restore always'));

for (const state of ['enabled', 'disabled', 'blocked', 'missing', 'browser only']) {
  test('Cursor browser registration and capability: ' + state, t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-browser-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    for (const dir of ['common', 'cursor', 'browser']) {
      if (state !== 'missing' || dir !== 'browser')
        fs.symlinkSync(path.join(root, dir), path.join(home, dir), 'dir');
    }
    const user = { mcpServers: { agenthub_browser: { command: 'replacement' }, custom: { command: 'keep' } } };
    fs.writeFileSync(path.join(home, 'user.json'), JSON.stringify(user));
    const file = path.join(home, 'mcp.json');
    fs.writeFileSync(file, JSON.stringify(user));
    const env = {
      PATH: process.env.PATH, HOME: home, RUNTIME: home, CURSOR_CONFIG_DIR: home,
      AGENTHUB_CALLBACK_URL: 'https://example.com', AGENTHUB_CALLBACK_TOKEN: 'synthetic',
      AGENTHUB_HAS_MCP: state === 'browser only' ? '0' : '1',
      // entrypoint-common.sh sets it before this part runs.
      AGENTHUB_USER_MCP: state === 'browser only' ? '' : path.join(home, 'user.json'),
      AGENTHUB_BROWSER_ENABLED: state === 'disabled' ? '0' : '1',
      AGENTHUB_MODE: 'scheduled', AGENTHUB_RUN_UID: 'job-1', AGENTHUB_POD_UID: 'pod-1',
      AGENTHUB_BLOCKED_MCP_SERVERS: state === 'blocked' ? '["agenthub_browser"]' : '[]'
    };
    const flags = execFileSync('node', [path.join(root, 'common/mcp-startup-policy.js')], { env });
    const hasMcp = execFileSync('bash', ['-eu', '-c', flags + registration + '\necho "$AGENTHUB_HAS_MCP"'], { env, encoding: 'utf8' }).trim();
    const { mcpServers } = JSON.parse(fs.readFileSync(file));
    const enabled = state === 'enabled' || state === 'browser only';
    assert.equal(!!mcpServers.agenthub_browser, enabled);
    assert.equal(capabilityBlock(env, home).includes('agenthub_browser'), enabled);
    assert.equal(mcpServers.custom?.command, state === 'browser only' ? undefined : 'keep');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    if (!enabled) return;
    assert.deepEqual(mcpServers.agenthub_browser, {
      command: 'node', args: [path.join(home, 'browser/server.mjs')],
      env: Object.fromEntries(['AGENTHUB_CALLBACK_URL', 'AGENTHUB_CALLBACK_TOKEN', 'AGENTHUB_MODE', 'AGENTHUB_RUN_UID', 'AGENTHUB_POD_UID']
        .map(name => [name, '${env:' + name + '}']))
    });
    assert.match(capabilityBlock(env, home), /nobody can help/);
    // Having the server is no permission: without auto-approve an unattended run is held to the allow list.
    for (const AGENTHUB_MODE of ['autonomous', 'scheduled']) {
      const { args } = buildCommand({ AGENTHUB_MODE, AGENTHUB_HAS_MCP: hasMcp, AGENTHUB_PROMPT: 'check' }, false);
      assert.deepEqual(args.filter(arg => /force|approve|yolo/.test(arg)), []);
    }
    assert.equal(hasMcp, env.AGENTHUB_HAS_MCP);
  });
}

test('Cursor browser permission stays limited to the requested tools', () => {
  const allow = allowedMcpTools => JSON.parse(writeCliConfig({ allowedMcpTools, allowedTools: [], allowedCommands: [] })).permissions.allow;
  assert.deepEqual(allow([]), []);
  assert.deepEqual(allow(['mcp__agenthub_browser__browser_snapshot']), ['Mcp(agenthub_browser:browser_snapshot)']);
  assert.deepEqual(allow(['agenthub_browser:browser_snapshot']), ['Mcp(agenthub_browser:browser_snapshot)']);
  assert.deepEqual(allow(['mcp__agenthub_browser__*']), ['Mcp(agenthub_browser:*)']);
  assert.throws(() => allow(['mcp__agenthub_browser__browser_*']));
});

test('Cursor translates full names for all built-in tools', () => {
  const names = ['agenthub_sessions', 'agenthub_files', 'agenthub_network', 'agenthub_browser', 'skill-library'];
  const policy = { allowedMcpTools: names.map(name => 'mcp__' + name + '__*'), allowedTools: [], allowedCommands: [] };
  assert.deepEqual(JSON.parse(writeCliConfig(policy)).permissions.allow, names.map(name => 'Mcp(' + name + ':*)'));
});
