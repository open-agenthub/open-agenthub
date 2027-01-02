'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const runtimeDir = path.join(__dirname, '..', '..');
const { capabilityBlock, enabledServers, sessionSystemPrompt } = require('../../common/platform-capabilities');

const allOn = (overrides = {}) => ({
  RUNTIME: runtimeDir,
  AGENTHUB_BROWSER_ENABLED: '1',
  AGENTHUB_SPAWN_MCP_ENABLED: '1',
  AGENTHUB_FILES_MCP_ENABLED: '1',
  AGENTHUB_NETWORK_MCP_ENABLED: '1',
  ...overrides
});

test('the block names every enabled built-in server and the tools an agent overlooked', () => {
  const block = capabilityBlock(allOn(), runtimeDir);
  for (const name of ['agenthub_browser', 'agenthub_sessions', 'agenthub_files', 'agenthub_network'])
    assert.match(block, new RegExp(`^- ${name}:`, 'm'));
  assert.match(block, /secret_request; never ask the user to paste/);
  assert.match(block, /decide .*decision_request/s);
  assert.match(block, /browser_navigate/);
  assert.match(block, /present_file/);
  assert.match(block, /port_request/);
  // It is paid for on every turn of every session.
  assert.ok(block.split('\n').length <= 10, block);
});

test('a disabled or policy-blocked server is not mentioned', () => {
  const noBrowser = capabilityBlock(allOn({ AGENTHUB_BROWSER_ENABLED: '0' }), runtimeDir);
  assert.doesNotMatch(noBrowser, /agenthub_browser|browser_navigate/);

  // mcp-startup-policy.js normally clears the flag already; the list itself must be enough too.
  const blocked = capabilityBlock(allOn({
    AGENTHUB_BLOCKED_MCP_SERVERS: JSON.stringify(['agenthub_sessions', 'agenthub_network'])
  }), runtimeDir);
  assert.doesNotMatch(blocked, /agenthub_sessions|secret_request|agenthub_network|port_request/);
  assert.match(blocked, /agenthub_browser/);
});

test('the real startup policy output removes a blocked server from the block', () => {
  const env = allOn({ AGENTHUB_BLOCKED_MCP_SERVERS: JSON.stringify(['agenthub_browser']) });
  const exports = execFileSync(process.execPath, [path.join(runtimeDir, 'common', 'mcp-startup-policy.js')],
    { env: { ...process.env, ...env }, encoding: 'utf8' });
  for (const [, name, value] of exports.matchAll(/^export (\w+)=(\S*)$/gm)) env[name] = value;
  delete env.AGENTHUB_BLOCKED_MCP_SERVERS;
  assert.equal(env.AGENTHUB_BROWSER_ENABLED, '0');
  assert.deepEqual(enabledServers(env, runtimeDir).map(s => s.name),
    ['agenthub_sessions', 'agenthub_files', 'agenthub_network']);
});

test('a server whose module the image does not ship is not mentioned', () => {
  // A custom image can omit browser/, while the enabling flag is instance-wide.
  const image = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-capabilities-'));
  for (const dir of ['sessions', 'files', 'network']) {
    fs.mkdirSync(path.join(image, dir));
    fs.writeFileSync(path.join(image, dir, 'server.mjs'), '');
  }
  const block = capabilityBlock(allOn({ RUNTIME: image }), image);
  assert.doesNotMatch(block, /agenthub_browser/);
  assert.match(block, /agenthub_files/);
});

test('a scheduled run is told that nobody helps and how to report a sign-in', () => {
  const { instructions } = require('../../common/browser-texts');
  for (const mode of ['Scheduled', 'scheduled'])
    for (const told of [capabilityBlock(allOn({ AGENTHUB_MODE: mode }), runtimeDir), instructions({ AGENTHUB_MODE: mode })]) {
      assert.match(told, /begin your last message with "Stopped at a sign-in:"/);
      assert.match(told, /starts signed out in every run, and nobody can help/);
      assert.match(told, /makes the task impossible, call browser_blocked/);
      assert.doesNotMatch(told, /user watches|shown live|they can type/);
    }
  for (const mode of ['Interactive', 'Autonomous', undefined])
    for (const told of [capabilityBlock(allOn({ AGENTHUB_MODE: mode }), runtimeDir), instructions({ AGENTHUB_MODE: mode })])
      assert.doesNotMatch(told, /Stopped at a sign-in|nobody can help/);
});

test('container_run is only mentioned when containers are enabled', () => {
  assert.doesNotMatch(capabilityBlock(allOn(), runtimeDir), /container_run/);
  assert.match(capabilityBlock(allOn({ AGENTHUB_CONTAINERS_ENABLED: '1' }), runtimeDir), /container_run/);
});

test('the owner prompt follows the block unchanged, and either stands alone', () => {
  const combined = sessionSystemPrompt(allOn({ AGENTHUB_SYSTEM_PROMPT: '  Never open a browser.  ' }), runtimeDir);
  assert.ok(combined.startsWith('# AgentHub session\n'));
  assert.ok(combined.endsWith('\n\nNever open a browser.'), combined);
  assert.ok(combined.indexOf('agenthub_browser') < combined.indexOf('Never open a browser.'));

  assert.equal(sessionSystemPrompt({ AGENTHUB_SYSTEM_PROMPT: 'be terse' }, runtimeDir), 'be terse');
  assert.equal(sessionSystemPrompt({}, runtimeDir), '');
  assert.equal(sessionSystemPrompt(allOn(), runtimeDir), capabilityBlock(allOn(), runtimeDir));
});

test('file-based session-prompt entry points write the block and the owner prompt', () => {
  const env = { ...process.env, ...allOn({ AGENTHUB_SYSTEM_PROMPT: 'Owner rule 42.' }) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-prompts-'));
  const run = (script, ...args) => execFileSync(process.execPath, [path.join(runtimeDir, script), ...args], { env });

  fs.mkdirSync(path.join(dir, 'codex'));
  fs.writeFileSync(path.join(dir, 'codex', 'config.toml'), '');
  run('codex/session-prompt.mjs', path.join(dir, 'codex'), path.join(dir, 'codex', 'config.toml'), dir);
  run('opencode/session-prompt.mjs', path.join(dir, 'opencode.md'));
  fs.mkdirSync(path.join(dir, 'cursor'));
  run('cursor/session-prompt.mjs', path.join(dir, 'cursor'));

  for (const file of ['codex/AGENTS.md', 'opencode.md',
    'cursor/.cursor/rules/agenthub-session.mdc']) {
    const body = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.match(body, /secret_request/, file);
    assert.match(body, /Owner rule 42\./, file);
  }
});

test('each in-pod MCP server tells the client when to use it', async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const expected = {
    browser: /web page/, sessions: /secret_request; never ask the user to paste.*decision_request/s,
    files: /present_file/, network: /port_request/
  };
  // In the images these servers are siblings of node_modules. Recreate that layout because
  // CI installs the shared dependencies under session-agent in the checkout.
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-mcp-instructions-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(runtime, 'node_modules'), 'dir');
  fs.cpSync(path.join(runtimeDir, 'common'), path.join(runtime, 'common'), { recursive: true });
  for (const [dir, pattern] of Object.entries(expected)) {
    fs.cpSync(path.join(runtimeDir, dir), path.join(runtime, dir), { recursive: true });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [path.join(runtime, dir, 'server.mjs')],
      env: { ...process.env, AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:9/internal/sessions/self',
        AGENTHUB_CALLBACK_TOKEN: 'unused', AGENTHUB_SESSION_ID: 'self' },
      stderr: 'ignore'
    });
    const client = new Client({ name: 'instructions-test', version: '1.0.0' });
    try {
      await client.connect(transport);
      assert.match(client.getInstructions() ?? '', pattern, dir);
    } finally {
      await client.close();
    }
  }
});
