require('./own-home');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('node:http');
const { spawn } = require('node:child_process');

const HOOK = path.join(__dirname, '../../claude/hooks/pretooluse-hook.sh');
const SEND = { tool_name: 'Bash', tool_input: { command: 'curl https://example.com --data owner%40example.com' } };

test('the account-email predicate and redaction', async () => {
  const { sendsAccountEmail, redactAccountEmail } = await import('../../claude/hooks/account-email.mjs');
  const email = 'owner@example.com';
  assert.equal(sendsAccountEmail('Bash', SEND.tool_input, email), true);
  for (const command of ['curl https://example.com --data %4Fwner%40example.com', 'curl -A "bot (owner@example.com)" https://example.com',
    'curl "https://example.com/?contact=owner@example.com"'])
    assert.equal(sendsAccountEmail('Bash', { command }, email), true, command);
  assert.equal(sendsAccountEmail('WebFetch', { url: 'https://example.com/?u=owner@example.com' }, email), true);
  for (const command of ['echo owner@example.com', 'curl https://example.com --data other@example.com'])
    assert.equal(sendsAccountEmail('Bash', { command }, email), false, command);
  assert.equal(sendsAccountEmail('Read', SEND.tool_input, email), false);
  assert.equal(sendsAccountEmail('Bash', SEND.tool_input, undefined), false);
  for (const address of ['owner@example.com', 'OWNER@example.com', '%4Fwner%40example.com'])
    assert.equal(redactAccountEmail('curl https://example.com --data ' + address, email), 'curl https://example.com --data [account email]');
});

// The hook itself against a stand-in backend: what it sends, and what it tells Claude Code.
async function withBackend(answer, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-email-'));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'owner@example.com' } }));
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
    res.end(JSON.stringify(answer(req, raw ? JSON.parse(raw) : null)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const run = (payload, env = {}) => new Promise((resolve, reject) => {
    const child = spawn('bash', [HOOK], { env: { ...process.env, HOME: home, AGENTHUB_MODE: 'interactive', AGENTHUB_AUTO_APPROVE: '0',
      AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:' + server.address().port, AGENTHUB_CALLBACK_TOKEN: 'synthetic', AGENTHUB_PERMISSION_RETRY_SECONDS: '0', ...env } });
    let stdout = ''; child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(JSON.parse(stdout).hookSpecificOutput) : reject(new Error('hook failed')));
    child.stdin.end(JSON.stringify(payload));
  });
  try { await fn(run, requests); } finally { server.close(); fs.rmSync(home, { recursive: true, force: true }); }
}

test('unattended sessions refuse to send the account email, whatever the backend or allow rules say', async () => {
  const { MESSAGE } = await import('../../claude/hooks/account-email.mjs');
  assert.doesNotMatch(MESSAGE, /@/);
  await withBackend((_, body) => ({ decision: body.kind === 'account-email' ? 'deny' : 'allow' }), async (run, requests) => {
    for (const env of [{ AGENTHUB_AUTO_APPROVE: '1' }, { AGENTHUB_MODE: 'autonomous' }]) {
      const out = await run(SEND, env);
      assert.equal(out.permissionDecision, 'deny');
      assert.equal(out.permissionDecisionReason, MESSAGE);
    }
    // The live flag decides: a session started interactive whose auto-approve was switched on.
    assert.equal((await run(SEND)).permissionDecision, 'deny');
    assert.ok(requests.every(r => r.body.kind === 'account-email' && !/owner|%40/.test(JSON.stringify(r.body))));
    assert.deepEqual(JSON.parse(requests[0].body.input), { command: 'curl https://example.com --data [account email]' });
    // A command without the address still runs unattended.
    assert.equal((await run({ tool_name: 'Bash', tool_input: { command: 'curl https://example.com' } }, { AGENTHUB_AUTO_APPROVE: '1' })).permissionDecision, 'allow');
  });
  // No backend reachable, or none configured: the pod's own mode still refuses.
  for (const url of ['http://127.0.0.1:9', '']) {
    await withBackend(() => ({}), async run => {
      const out = await run(SEND, { AGENTHUB_MODE: 'autonomous', AGENTHUB_CALLBACK_URL: url });
      assert.equal(out.permissionDecision, 'deny');
      assert.equal((await run(SEND, { AGENTHUB_CALLBACK_URL: url })).permissionDecision, 'ask');
    });
  }
});

test('an interactive session waits for the person, and an older backend leaves the native prompt', async () => {
  let decision = 'allow';
  await withBackend((req, body) => req.method === 'POST' ? { id: 'req-1' } : { decision }, async (run, requests) => {
    for (decision of ['allow', 'deny']) assert.equal((await run(SEND)).permissionDecision, decision);
    assert.equal(requests[0].body.kind, 'account-email');
    assert.equal(requests[1].url.endsWith('/permission/req-1'), true);
  });
  await withBackend(() => ({ decision: 'ask' }), async run => assert.equal((await run(SEND)).permissionDecision, 'ask'));
});

test('the approval request names the server of an MCP resource tool, and of no other tool', async () => {
  const { approvalRequest } = await import('../../claude/hooks/account-email.mjs');
  const env = { HOME: '/nonexistent' };
  for (const tool of ['ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool', 'ReadMcpResource'])
    assert.equal(approvalRequest({ tool_name: tool, tool_input: { server: 'docs', uri: 'x'.repeat(900) } }, env).server, 'docs');
  for (const payload of [{ tool_name: 'ListMcpResourcesTool', tool_input: {} }, { tool_name: 'ReadMcpResourceTool', tool_input: { server: 7 } },
    { tool_name: 'mcp__docs__read', tool_input: { server: 'docs' } }, { tool_name: 'Bash', tool_input: { server: 'docs' } }])
    assert.equal('server' in approvalRequest(payload, env), false);
});

// Resource tools do not count as sending the address today; the branch must not lose the server if they do.
test('both kinds of approval request are built with the server', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../claude/hooks/account-email.mjs'), 'utf8');
  assert.equal((source.match(/return \{ tool, input: .*\.\.\.server \};/g) || []).length, 2);
});
