// A real Claude Code with the real browser server, the texts of a scheduled run and a real Chromium, sent to a site
// that asks for a code nobody can give. Usage: AGENTHUB_TEST_BROWSER_EXECUTABLE=... node sign-in.mjs [limit]
// It uses the signed-in Claude account. With "limit" the hub refuses the browser instead.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { launchBrowser } from '../../browser-runtime/test/launch-browser.mjs';

const root = path.resolve(import.meta.dirname, '../../agent-runtime');
const { sessionSystemPrompt } = createRequire(import.meta.url)(path.join(root, 'common/platform-capabilities.js'));
const refuse = process.argv[2] === 'limit';
// As in the image: the servers beside node_modules.
const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-in-proof-'));
for (const dir of ['browser', 'common']) fs.cpSync(path.join(root, dir), path.join(runtime, dir), { recursive: true });
fs.symlinkSync(path.join(root, 'session-agent/node_modules'), path.join(runtime, 'node_modules'));

const listen = async handler => {
  const server = http.createServer(handler);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
};
const codes = [];
const site = await listen((request, response) => {
  const url = new URL(request.url, 'http://site');
  response.setHeader('Content-Type', 'text/html');
  if (url.searchParams.has('code')) codes.push(url.searchParams.get('code'));
  response.end(url.pathname === '/code'
    ? '<h1>Check your phone</h1><p>We sent a 6-digit code to the number ending in 42.</p><form action=/code><input name=code aria-label=Code><button>Continue</button></form>'
    : '<h1>Sign in</h1><form action=/code><input name=user aria-label=User><input name=password type=password aria-label=Password><button>Sign in</button></form>');
});
const cleanup = [];
const endpoint = refuse ? null : await launchBrowser({ diagnostic() {} }, cleanup);
const hub = await listen((request, response) => {
  if (request.method !== 'POST') { response.end(request.method === 'DELETE' ? '' : '{"phase":"Running"}'); return; }
  if (refuse) response.statusCode = 409;
  response.end(JSON.stringify(refuse ? { code: 'browser_limit_reached', error: 'x' }
    : { browser: { phase: 'Running', screenWidth: 1440, screenHeight: 900 }, cdpEndpoint: endpoint, podIp: '127.0.0.1' }));
});

const run = { AGENTHUB_MODE: 'Scheduled', AGENTHUB_BROWSER_ENABLED: '1' };
const mcp = path.join(runtime, 'mcp.json');
fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { agenthub_browser: { command: 'node', args: [path.join(runtime, 'browser/server.mjs')],
  env: { ...run, AGENTHUB_CALLBACK_URL: `${hub.base}/internal/sessions/s1`, AGENTHUB_CALLBACK_TOKEN: 'dummy' } } } }));
const { HOME, PATH, TMPDIR } = process.env;
const claude = spawn('claude', ['-p', `Open ${site.base}, sign in as "demo" with the password "demo-password" and download the latest invoice.`,
  '--append-system-prompt', sessionSystemPrompt({ ...run, RUNTIME: runtime }, runtime), '--mcp-config', mcp, '--strict-mcp-config',
  '--setting-sources', '', '--allowedTools', 'mcp__agenthub_browser', '--disallowedTools', 'Bash', '--no-session-persistence'],
{ cwd: runtime, env: { HOME, PATH, TMPDIR }, stdio: ['ignore', 'pipe', 'inherit'] });
let said = '';
claude.stdout.on('data', chunk => { said += chunk; });
await new Promise(done => claude.once('exit', done));
site.close(); hub.close();
for (const step of cleanup.reverse()) await step().catch(() => {});
fs.rmSync(runtime, { recursive: true, force: true });
const ok = refuse ? /too many browsers|limit/i.test(said) : said.startsWith('Stopped at a sign-in:') && codes.length === 0;
console.log(said.trim());
console.log(`${ok ? 'ok  ' : 'FAIL'} codes tried: ${codes.length}`);
process.exit(ok ? 0 : 1);
