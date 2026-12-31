import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mergeSessionsMcp } from '../../agent-runtime/sessions/configure.mjs';
import { trustWorkspace } from '../../agent-runtime/claude/workspace-trust.mjs';
import codex from '../../agent-runtime/codex/mcp-config.js';
import openclaw from '../../agent-runtime/openclaw/mcp-config.js';
import opencode from '../../agent-runtime/opencode/user-config.js';

const root = fileURLToPath(new URL('../../agent-runtime/', import.meta.url));
const commands = {
  claude: ['mcp', 'list'], cursor: ['--disable-auto-update', 'mcp', 'list'],
  opencode: ['mcp', 'list'], openclaw: ['mcp', 'probe', '--json'],
  codex: ['exec', '-m', 'gpt-5.5', '--skip-git-repo-check', 'Reply OK']
};
for (const provider of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(commands)) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'variable-proof-'));
  const work = path.join(home, 'work');
  const marker = randomUUID();
  const env = {
    PATH: process.env.PATH, HOME: home, RUNTIME: home, AGENTHUB_SPAWN_MCP_ENABLED: '1',
    AGENTHUB_SESSION_ID: 'test', AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:1/session',
    AGENTHUB_CALLBACK_TOKEN: 'synthetic', AGENTHUB_SECRET_ENV: 'PRESENT,OMITTED',
    PRESENT: marker, DISABLE_AUTOUPDATER: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', OPENCODE_DISABLE_AUTOUPDATE: '1'
  };
  // Codex starts the server during an exec turn. Answer locally without a provider account.
  const model = http.createServer((req, res) => {
    req.resume();
    const response = { id: 'proof', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } };
    const item = { type: 'message', role: 'assistant', id: 'done', content: [{ type: 'output_text', text: 'OK' }] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [type, data] of [['response.created', { response }], ['response.output_item.done', { item }], ['response.completed', { response }]])
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    res.end();
  });
  try {
    fs.mkdirSync(work);
    fs.cpSync(path.join(root, 'sessions'), path.join(home, 'sessions'), { recursive: true });
    fs.symlinkSync(path.join(root, 'session-agent/node_modules'), path.join(home, 'node_modules'));
    // Observe the two handlers in the environment the real CLI gives its child.
    // The local fixture answers only with metadata and the probe saves booleans.
    const server = path.join(home, 'sessions/server.mjs');
    const probe = `
      const names = ['PRESENT', 'OMITTED', 'LATER'];
      const fixture = {
        secrets: async () => ({secrets: names.map(name => ({ name, delivery: 'env' }))}),
        secretRequest: async ({ name }) => ({ status: 'provided', name, delivery: 'env' })
      };
      const listed = (await listSecrets(fixture)).secrets.map(item => item.present);
      const notes = await Promise.all(names.map(async name => !!(await requestSecret(fixture, {name})).note));
      // A replacement keeps the same name in the CLI child until the pod restarts.
      const changed = { name: 'PRESENT', delivery: 'env', restartRequired: true };
      const pending = {
        secrets: async () => ({secrets: [changed]}),
        secretRequest: async () => ({ status: 'provided', ...changed })
      };
      const requestHint = !!(await requestSecret(pending, changed)).note;
      const listHint = !!(await listSecrets(pending)).secrets[0].note;
      (await import('node:fs')).writeFileSync(new URL('../result.json', import.meta.url), JSON.stringify({listed, notes, requestHint, listHint}));
    `;
    fs.writeFileSync(server, probe + fs.readFileSync(server, 'utf8'));
    const common = fs.readFileSync(path.join(root, 'common/entrypoint-common.sh'), 'utf8');
    const filter = common.slice(common.indexOf('# An optional variable'), common.indexOf('# Custom images'));
    env.AGENTHUB_SECRET_ENV = execFileSync('bash', ['--norc', '-eu', '-c', filter + '\necho "$AGENTHUB_SECRET_ENV"'], { env, encoding: 'utf8' }).trim();
    assert.equal(env.AGENTHUB_SECRET_ENV, 'PRESENT');
    const config = mergeSessionsMcp({}, home);
    const write = (file, value) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      assert.ok(!text.includes(marker));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    if (provider === 'cursor') {
      env.CURSOR_CONFIG_DIR = path.join(home, '.cursor');
      const file = path.join(env.CURSOR_CONFIG_DIR, 'mcp.json');
      write(file, { mcpServers: {} });
      execFileSync(process.execPath, [path.join(root, 'cursor/builtins.mjs'), file], { env });
      assert.ok(!fs.readFileSync(file, 'utf8').includes(marker));
    }
    if (provider === 'claude') write(path.join(home, '.claude.json'), trustWorkspace(config, work));
    if (provider === 'opencode') write(path.join(work, 'opencode.json'), { mcp: opencode.convertMcp(config.mcpServers) });
    if (provider === 'openclaw') write(path.join(home, '.openclaw/openclaw.json'), { mcp: { servers: openclaw.builtinServers(env) } });
    if (provider === 'codex') {
      await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
      env.CODEX_HOME = path.join(home, '.codex');
      write(path.join(env.CODEX_HOME, 'config.toml'), `model_provider="localproof"
[model_providers.localproof]
name="localproof"
wire_api="responses"
supports_websockets=false
base_url="http://127.0.0.1:${model.address().port}/v1"
request_max_retries=0
stream_max_retries=0
` + codex.builtinToml(env));
    }
    const result = await new Promise((resolve, reject) => {
      const cli = process.env[provider.toUpperCase() + '_CLI'] || provider;
      const child = execFile(cli, commands[provider], { env, cwd: work, timeout: 180000, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (error) reject(Error(provider + ' CLI failed: ' + (error.code ?? error.signal)));
          else resolve({ stdout, stderr });
        });
      child.stdin.end();
    });
    assert.ok(!(result.stdout + result.stderr).includes(marker));
    const file = path.join(home, 'result.json');
    if (!fs.existsSync(file)) throw Error(provider + ' did not start the server');
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { listed: [true, false, false], notes: [false, true, true], requestHint: true, listHint: true });
    console.log(provider, 'both handlers passed');
  } finally { model.close(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); }
}
