'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const timedOutReason = 'Nobody answered the AgentHub approval in time; tool call denied. Ask the agent to try again.';
const unavailableReason = 'AgentHub approval unavailable; tool call denied. Retry when approval is available.';
const hookPath = path.join(__dirname, '..', '..', 'codex', 'policy-hook.js');
const requirementsPath = path.join(__dirname, '..', '..', 'codex', 'requirements.toml');

// The hub files a request once per nonce, so every request needs one of its own.
function withoutNonce(text) {
  const { nonce, ...body } = JSON.parse(text);
  assert.match(nonce, /^[0-9a-f-]{36}$/);
  return body;
}

function runHook(input, environment = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath], {
      env: { ...process.env, AGENTHUB_CALLBACK_TOKEN: 'callback-secret',
        // No wait for a hub that is away, unless a test is about that.
        AGENTHUB_PERMISSION_RETRY_SECONDS: '0', ...environment },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('hook timed out'));
    }, 12000);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timeout);
      resolve({ code, stdout, stderr, output: stdout ? JSON.parse(stdout) : null });
    });
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

function startServer(responses) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push({ path: request.url, method: request.method, token: request.headers['x-agent-token'], body });
      const reply = responses.shift() ?? { status: 500, body: '{}' };
      response.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' });
      response.end(reply.body);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      requests,
      close: () => new Promise(done => server.close(done))
    }));
  });
}

function preTool(tool = 'Bash', input = { command: 'git status' }) {
  return { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input };
}

test('PreToolUse posts only tool/input and emits the pinned Codex deny shape', async () => {
  const server = await startServer([{ body: '{"decision":"deny","reason":"do not echo command"}' }]);
  try {
    const result = await runHook(preTool(), {
      AGENTHUB_CALLBACK_URL: server.url,
      AGENTHUB_MODE: 'autonomous'
    });
    assert.equal(result.code, 0);
    assert.deepEqual(result.output, {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Blocked by the session policy.'
      }
    });
    assert.deepEqual(JSON.parse(server.requests[0].body), {
      tool: 'Bash', input: { command: 'git status' }
    });
    assert.equal(server.requests[0].path, '/agent-policy');
    assert.equal(server.requests[0].token, 'callback-secret');
    assert.doesNotMatch(result.stdout + result.stderr, /callback-secret|git status|do not echo command/);
  } finally {
    await server.close();
  }
});

test('allowed PreToolUse exits silently so Codex continues', async () => {
  const server = await startServer([{ body: '{"decision":"allow","reason":"ok"}' }]);
  try {
    const result = await runHook(preTool(), { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'scheduled' });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  } finally {
    await server.close();
  }
});

test('interactive PreToolUse resolves approval and callback failures deny', async () => {
  const server = await startServer([
    { body: '{"decision":"ask"}' },
    { body: '{"decision":"allow"}' },
    { body: '{"decision":"ask"}' }
  ]);
  try {
    const ask = await runHook(preTool(), { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'interactive' });
    assert.equal(ask.stdout, '');
    assert.deepEqual(server.requests.map(request => request.path),
      ['/agent-policy', '/permission', '/agent-policy']);
  } finally {
    await server.close();
  }
  const failed = await runHook(preTool(), {
    AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:1', AGENTHUB_MODE: 'interactive'
  });
  assert.equal(failed.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(failed.stderr, '');
});

test('interactive MCP initial policy callback failure fails closed for every hook event', async () => {
  for (const hook_event_name of ['PreToolUse', 'PermissionRequest']) {
    const result = await runHook({
      hook_event_name, tool_name: 'mcp__docs__search', tool_input: { query: 'private-query' }
    }, { AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:1', AGENTHUB_MODE: 'interactive' });
    if (hook_event_name === 'PreToolUse') {
      assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
    } else {
      assert.deepEqual(result.output, {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'deny', message: unavailableReason }
        }
      });
    }
    assert.equal(result.stderr, '');
    assert.doesNotMatch(result.stdout + result.stderr, /private-query/);
  }
});

test('interactive MCP invalid tool input denies before any callback or approval', async () => {
  const server = await startServer([]);
  const invalidEvents = [
    { hook_event_name: 'PreToolUse', tool_name: 'mcp__docs__search' },
    { hook_event_name: 'PermissionRequest', tool_name: 'mcp__docs__search' },
    { hook_event_name: 'PreToolUse', tool_name: 'mcp__docs__search', tool_input: null },
    { hook_event_name: 'PermissionRequest', tool_name: 'mcp__docs__search', tool_input: 'invalid' },
    { hook_event_name: 'PermissionRequest', tool_name: 'mcp__docs__search', tool_input: [] }
  ];
  try {
    for (const payload of invalidEvents) {
      const result = await runHook(payload, {
        AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'interactive'
      });
      if (payload.hook_event_name === 'PermissionRequest') {
        assert.deepEqual(result.output, {
          hookSpecificOutput: {
            hookEventName: 'PermissionRequest',
            decision: { behavior: 'deny', message: unavailableReason }
          }
        });
      } else {
        assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
      }
      assert.equal(result.stderr, '');
    }
    assert.deepEqual(server.requests, []);
  } finally {
    await server.close();
  }
});

test('interactive non-MCP missing tool input denies without native fallback', async () => {
  const server = await startServer([]);
  try {
    const result = await runHook({ hook_event_name: 'PermissionRequest', tool_name: 'Bash' }, {
      AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'interactive'
    });
    assert.equal(result.output.hookSpecificOutput.decision.behavior, 'deny');
    assert.equal(result.stderr, '');
    assert.deepEqual(server.requests, []);
  } finally {
    await server.close();
  }
});

test('non-interactive callback and malformed-response failures fail closed', async () => {
  const unavailable = await runHook(preTool(), {
    AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:1', AGENTHUB_MODE: 'autonomous'
  });
  assert.equal(unavailable.output.hookSpecificOutput.permissionDecision, 'deny');

  const server = await startServer([{ body: '{"decision":"ALLOW"}' }]);
  try {
    const malformed = await runHook(preTool(), {
      AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'scheduled'
    });
    assert.equal(malformed.output.hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    await server.close();
  }
});

test('oversized or malformed hook input is bounded and fails closed without leaking it', async () => {
  const oversized = `{"secret":"${'x'.repeat(300_000)}"}`;
  const result = await runHook(oversized, { AGENTHUB_MODE: 'autonomous' });
  assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(result.stdout.length < 300);
  assert.equal(result.stderr, '');
});

test('PermissionRequest checks policy before contacting out-of-band approval', async () => {
  const server = await startServer([{ body: '{"decision":"deny"}' }]);
  try {
    const result = await runHook({
      hook_event_name: 'PermissionRequest', tool_name: 'mcp__docs__search', tool_input: { query: 'secret' }
    }, { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'interactive' });
    assert.deepEqual(result.output, {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: 'Blocked by the session policy.' }
      }
    });
    assert.deepEqual(server.requests.map(request => request.path), ['/agent-policy']);
  } finally {
    await server.close();
  }
});

test('permission request sends a fixed MCP descriptor without tool input', async () => {
  const secret = 'mcp-sensitive-fixture';
  const server = await startServer([
    { body: '{"decision":"ask"}' },
    { body: '{"decision":"deny"}' }
  ]);
  try {
    const result = await runHook({
      hook_event_name: 'PermissionRequest', tool_name: 'mcp__docs__search',
      tool_input: { query: secret, path: `/private/${secret}` }
    }, { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'interactive' });
    const permission = server.requests.find(request => request.path === '/permission');
    assert.deepEqual(withoutNonce(permission.body), {
      tool: 'mcp__docs__search', input: 'MCP tool request'
    });
    assert.doesNotMatch(permission.body, new RegExp(secret));
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret));
    assert.equal(result.output.hookSpecificOutput.decision.behavior, 'deny');
  } finally {
    await server.close();
  }
});

test('non-interactive PermissionRequest still asks approval after policy approval', async () => {
  const server = await startServer([
    { body: '{"decision":"allow"}' },
    { body: '{"decision":"allow"}' },
    { body: '{"decision":"allow"}' }
  ]);
  try {
    const result = await runHook({
      hook_event_name: 'PermissionRequest', tool_name: 'Bash',
      tool_input: { command: 'git status' }
    }, { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'autonomous' });
    assert.deepEqual(result.output, {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest', decision: { behavior: 'allow' }
      }
    });
    // Deciding this locally is what it used to do, and it is why switching auto-approve off
    // on an unattended session changed nothing: the endpoint that reads the flag was skipped.
    assert.deepEqual(server.requests.map(request => request.path),
      ['/agent-policy', '/permission', '/agent-policy']);
  } finally {
    await server.close();
  }
});

// The reported failure, on the Codex side: /agent-policy answers "ask" for a tool the allow list
// does not cover once the session auto-approves, and the answer has to come from /permission.
// Denying "ask" unattended -- the old behaviour -- held the session to its allow list and left an
// empty one unable to call anything at all.
test('an uncovered unattended call is auto-approved through the permission endpoint', async () => {
  const server = await startServer([
    { body: '{"decision":"ask","reason":"Not covered by the session tool policy."}' },
    { body: '{"decision":"allow"}' },
    { body: '{"decision":"ask"}' }
  ]);
  try {
    const result = await runHook({
      hook_event_name: 'PermissionRequest', tool_name: 'WebFetch',
      tool_input: { url: 'https://example.com' }
    }, { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'autonomous' });
    assert.deepEqual(result.output, {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest', decision: { behavior: 'allow' }
      }
    });
    assert.deepEqual(server.requests.map(request => request.path),
      ['/agent-policy', '/permission', '/agent-policy']);
  } finally {
    await server.close();
  }
});

test('PreToolUse in every mode resolves approval before full-access execution', async () => {
  for (const [mode, decision] of ['interactive', 'autonomous'].flatMap(mode => ['allow', 'deny'].map(decision => [mode, decision]))) {
    const server = await startServer([
      { body: '{"decision":"ask"}' },
      { body: JSON.stringify({ decision }) },
      { body: '{"decision":"allow"}' }
    ]);
    try {
      const result = await runHook(preTool(), {
        AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: mode
      });
      if (decision === 'allow') assert.equal(result.stdout, '');
      else assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
      assert.deepEqual(server.requests.map(request => request.path), decision === 'allow'
        ? ['/agent-policy', '/permission', '/agent-policy'] : ['/agent-policy', '/permission']);
    } finally {
      await server.close();
    }
  }
});

test('unattended PreToolUse fails closed when approval is unavailable or policy changes', async () => {
  for (const responses of [
    [{ body: '{"decision":"ask"}' }],
    [{ body: '{"decision":"ask"}' }, { body: '{"decision":"allow"}' }, { body: '{"decision":"deny"}' }],
    [{ body: '{"decision":"ask"}' }, { body: '{"decision":"allow"}' }, { status: 500, body: '{}' }]
  ]) {
    const server = await startServer(responses);
    try {
      const result = await runHook(preTool(), {
        AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'autonomous'
      });
      assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
    } finally { await server.close(); }
  }
});

test('an unanswered unattended approval fails closed instead of running', async () => {
  // Four shapes that each leave the hook without a decision: the endpoint refusing an "ask"
  // answer, an unusable request id, an exhausted poll budget, and an unreachable endpoint.
  const cases = [
    { name: 'ask answer', responses: [{ body: '{"decision":"ask"}' }, { body: '{"decision":"ask"}' }] },
    { name: 'unusable id', responses: [{ body: '{"decision":"ask"}' }, { body: '{"id":"not a valid id"}' }] },
    {
      name: 'poll budget',
      responses: [
        { body: '{"decision":"ask"}' }, { body: '{"id":"request-9"}' },
        { body: '{"decision":"pending"}' }, { body: '{"decision":"pending"}' }
      ]
    }
  ];

  for (const { name, responses } of cases) {
    const server = await startServer(responses);
    try {
      const result = await runHook({
        hook_event_name: 'PermissionRequest', tool_name: 'WebFetch',
        tool_input: { url: 'https://example.com' }
      }, {
        AGENTHUB_CALLBACK_URL: server.url,
        AGENTHUB_MODE: 'autonomous',
        AGENTHUB_APPROVAL_POLLS: '2',
        AGENTHUB_APPROVAL_INTERVAL_MS: '10'
      });
      assert.deepEqual(result.output, {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'deny', message: name === 'poll budget' ? timedOutReason : unavailableReason }
        }
      }, name);
    } finally {
      await server.close();
    }
  }

  const unreachable = await runHook({
    hook_event_name: 'PermissionRequest', tool_name: 'WebFetch',
    tool_input: { url: 'https://example.com' }
  }, { AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:1', AGENTHUB_MODE: 'autonomous' });
  assert.equal(unreachable.output.hookSpecificOutput.decision.behavior, 'deny');
});

test('an unanswered interactive approval denies without a native prompt', async () => {
  const server = await startServer([
    { body: '{"decision":"ask"}' },
    { body: '{"id":"request-8"}' },
    { body: '{"decision":"pending"}' },
    { body: '{"decision":"pending"}' }
  ]);
  try {
    const result = await runHook({
      hook_event_name: 'PermissionRequest', tool_name: 'WebFetch',
      tool_input: { url: 'https://example.com' }
    }, {
      AGENTHUB_CALLBACK_URL: server.url,
      AGENTHUB_MODE: 'interactive',
      AGENTHUB_APPROVAL_POLLS: '2',
      AGENTHUB_APPROVAL_INTERVAL_MS: '10'
    });
    assert.equal(result.output.hookSpecificOutput.decision.behavior, 'deny');
    assert.equal(result.output.hookSpecificOutput.decision.message, timedOutReason);
    assert.equal(result.stderr, '');
  } finally {
    await server.close();
  }
});

test('PermissionRequest polls approval, redacts Bash input, rechecks policy, and maps allow', async () => {
  const secret = 'bash-sensitive-fixture';
  const server = await startServer([
    { body: '{"decision":"ask"}' },
    { body: '{"id":"request-1"}' },
    { body: '{"decision":"pending"}' },
    { body: '{"decision":"allow"}' },
    { body: '{"decision":"ask"}' }
  ]);
  try {
    const result = await runHook({
      hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: `git push ${secret}` }
    }, {
      AGENTHUB_CALLBACK_URL: server.url,
      AGENTHUB_MODE: 'interactive',
      AGENTHUB_APPROVAL_POLLS: '2',
      AGENTHUB_APPROVAL_INTERVAL_MS: '10'
    });
    assert.deepEqual(result.output, {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest', decision: { behavior: 'allow' }
      }
    });
    assert.deepEqual(server.requests.map(request => request.path), [
      '/agent-policy', '/permission', '/permission/request-1', '/permission/request-1', '/agent-policy'
    ]);
    const permission = server.requests.find(request => request.path === '/permission');
    assert.deepEqual(withoutNonce(permission.body), { tool: 'Bash', input: 'Bash command' });
    assert.doesNotMatch(permission.body, new RegExp(secret));
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret));
  } finally {
    await server.close();
  }
});

test('MCP sharing change while approval is pending denies on final policy recheck', async () => {
  const server = await startServer([
    { body: '{"decision":"ask"}' },
    { body: '{"id":"request-2"}' },
    { body: '{"decision":"allow"}' },
    { body: '{"decision":"deny"}' }
  ]);
  try {
    const result = await runHook({
      hook_event_name: 'PermissionRequest', tool_name: 'mcp__docs__search',
      tool_input: { query: 'ordinary' }
    }, {
      AGENTHUB_CALLBACK_URL: server.url,
      AGENTHUB_MODE: 'interactive',
      AGENTHUB_APPROVAL_POLLS: '1',
      AGENTHUB_APPROVAL_INTERVAL_MS: '10'
    });
    assert.equal(result.output.hookSpecificOutput.decision.behavior, 'deny');
    assert.deepEqual(server.requests.map(request => request.path), [
      '/agent-policy', '/permission', '/permission/request-2', '/agent-policy'
    ]);
  } finally {
    await server.close();
  }
});

test('MCP policy recheck failure after approval fails closed', async () => {
  const server = await startServer([
    { body: '{"decision":"ask"}' },
    { body: '{"id":"request-3"}' },
    { body: '{"decision":"allowAlways"}' },
    { body: '{"decision":"ALLOW"}' }
  ]);
  try {
    const result = await runHook({
      hook_event_name: 'PermissionRequest', tool_name: 'mcp__docs__search',
      tool_input: { query: 'ordinary' }
    }, {
      AGENTHUB_CALLBACK_URL: server.url,
      AGENTHUB_MODE: 'interactive',
      AGENTHUB_APPROVAL_POLLS: '1',
      AGENTHUB_APPROVAL_INTERVAL_MS: '10'
    });
    assert.equal(result.output.hookSpecificOutput.decision.behavior, 'deny');
    assert.equal(server.requests.filter(request => request.path === '/agent-policy').length, 2);
  } finally {
    await server.close();
  }
});

test('non-MCP policy recheck failure after approval denies', async () => {
  const server = await startServer([
    { body: '{"decision":"ask"}' },
    { body: '{"decision":"allow"}' },
    { body: '{"decision":"ALLOW"}' }
  ]);
  try {
    const result = await runHook({
      hook_event_name: 'PermissionRequest', tool_name: 'Bash',
      tool_input: { command: 'git status' }
    }, { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'interactive' });
    assert.equal(result.output.hookSpecificOutput.decision.behavior, 'deny');
    assert.equal(result.stderr, '');
    assert.deepEqual(server.requests.map(request => request.path), [
      '/agent-policy', '/permission', '/agent-policy'
    ]);
  } finally {
    await server.close();
  }
});

test('system requirements own all tool hooks and exclude repository hooks', () => {
  const requirements = fs.readFileSync(requirementsPath, 'utf8');
  assert.match(requirements, /^allow_managed_hooks_only = true/m);
  assert.match(requirements, /^hooks = true/m);
  assert.match(requirements, /^managed_dir = "\/opt\/session-agent\/codex"/m);
  assert.match(requirements, /\[\[hooks\.PreToolUse\]\][\s\S]*matcher = "\*"/m);
  assert.match(requirements, /\[\[hooks\.PreToolUse\.hooks\]\][\s\S]*?timeout = 1860/m);
  assert.match(requirements, /\[\[hooks\.PermissionRequest\]\][\s\S]*matcher = "\*"/m);
});

test('runtime-owned requirements projector emits only approved standard and custom hook paths', () => {
  const { projectRequirements } = require('../../codex/project-requirements');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-codex-requirements-'));
  try {
    for (const runtime of ['/opt/session-agent/codex', '/opt/agenthub/session-agent/codex']) {
      const destination = path.join(directory, runtime.includes('agenthub') ? 'custom.toml' : 'standard.toml');
      projectRequirements(requirementsPath, destination, runtime);
      const projected = fs.readFileSync(destination, 'utf8');

      assert.match(projected, new RegExp(`managed_dir = "${runtime}"`));
      assert.match(projected, new RegExp(`command = "node ${runtime}/policy-hook\\.js"`));
      if (runtime.includes('agenthub')) {
        assert.doesNotMatch(projected, /\/opt\/session-agent\/codex/);
      }
    }

    assert.throws(() => projectRequirements(requirementsPath, path.join(directory, 'bad.toml'), '/tmp/codex'),
      /unsupported Codex managed runtime/i);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const mode of ['interactive', 'autonomous']) {
  test(`${mode} policy reads recover across a brief backend restart`, async () => {
    const server = await startServer([
      { status: 503, body: '{}' },
      { body: '{"decision":"ask"}' },
      { body: '{"decision":"allow"}' },
      { body: '{"decision":"ask"}' }
    ]);
    try {
      const result = await runHook(preTool(), { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: mode, AGENTHUB_PERMISSION_RETRY_SECONDS: '10' });
      assert.equal(result.stdout, '');
      assert.deepEqual(server.requests.map(request => request.path),
        ['/agent-policy', '/agent-policy', '/permission', '/agent-policy']);
    } finally { await server.close(); }
  });
}

test('a permission request whose answer was lost is repeated as the same one', async () => {
  const server = await startServer([
    { body: '{"decision":"ask"}' }, { status: 502, body: '{}' }, { body: '{"decision":"deny"}' }
  ]);
  try {
    const result = await runHook(preTool(), { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_PERMISSION_RETRY_SECONDS: '10' });
    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
    const [, first, second] = server.requests;
    assert.equal(first.path, '/permission');
    assert.equal(second.body, first.body);
    withoutNonce(first.body);
  } finally { await server.close(); }
});

test('a refusal is not repeated, a redirect included', async () => {
  for (const status of [302, 401, 404]) {
    const server = await startServer([{ status, body: '{}' }]);
    try {
      const result = await runHook(preTool(), { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_PERMISSION_RETRY_SECONDS: '10' });
      assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
      assert.equal(server.requests.length, 1);
    } finally { await server.close(); }
  }
});

test('approval polling recovers after backend restart without creating a second card', async () => {
  const server = await startServer([
    { body: '{"decision":"ask"}' },
    { body: '{"id":"request-retry"}' },
    { status: 503, body: '{}' },
    { body: '{"decision":"allow"}' },
    { body: '{"decision":"ask"}' }
  ]);
  try {
    const result = await runHook(preTool(), {
      AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'interactive', AGENTHUB_APPROVAL_INTERVAL_MS: '10'
    });
    assert.equal(result.stdout, '');
    assert.deepEqual(server.requests.map(request => request.path), [
      '/agent-policy', '/permission', '/permission/request-retry', '/permission/request-retry', '/agent-policy'
    ]);
  } finally { await server.close(); }
});

test('unavailable approval gives the agent an actionable reason without duplicate cards', async () => {
  const server = await startServer([
    { body: '{"decision":"ask"}' }, { status: 503, body: '{}' }
  ]);
  try {
    const result = await runHook(preTool(), { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'interactive' });
    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(result.output.hookSpecificOutput.permissionDecisionReason, /AgentHub approval unavailable.*tool call denied.*Retry/);
    assert.deepEqual(server.requests.map(request => request.path), ['/agent-policy', '/permission']);
  } finally { await server.close(); }
});

test('interactive approval accepts a late answer beyond the old 120-poll cap', async () => {
  const server = await startServer([
    { body: '{"decision":"ask"}' }, { body: '{"id":"late-answer"}' },
    ...Array.from({ length: 121 }, () => ({ body: '{"decision":"pending"}' })),
    { body: '{"decision":"allow"}' }, { body: '{"decision":"ask"}' }
  ]);
  try {
    const result = await runHook(preTool(), {
      AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'interactive',
      AGENTHUB_APPROVAL_INTERVAL_MS: '10'
    });
    assert.equal(result.stdout, '');
    assert.equal(server.requests.filter(request => request.path === '/permission/late-answer').length, 122);
  } finally { await server.close(); }
});

test('configured interactive deadline denies with a timeout reason, not an unavailable-service reason', async () => {
  const server = await startServer([
    { body: '{"decision":"ask"}' }, { body: '{"id":"short-budget"}' },
    ...Array.from({ length: 200 }, () => ({ body: '{"decision":"pending"}' }))
  ]);
  try {
    const started = Date.now();
    const result = await runHook(preTool(), {
      AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'interactive',
      AGENTHUB_CODEX_INTERACTIVE_APPROVAL_SECONDS: '1', AGENTHUB_APPROVAL_INTERVAL_MS: '10'
    });
    assert.equal(result.output.hookSpecificOutput.permissionDecisionReason, timedOutReason);
    assert.ok(Date.now() - started >= 1000);
    assert.ok(server.requests.filter(request => request.path === '/permission/short-budget').length < 200);
  } finally { await server.close(); }
});

test('interactive setting does not shorten unattended approval', async () => {
  const server = await startServer([
    { body: '{"decision":"ask"}' }, { body: '{"id":"unattended-window"}' },
    ...Array.from({ length: 121 }, () => ({ body: '{"decision":"pending"}' })),
    { body: '{"decision":"allow"}' }, { body: '{"decision":"ask"}' }
  ]);
  try {
    const result = await runHook(preTool(), {
      AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'autonomous',
      AGENTHUB_CODEX_INTERACTIVE_APPROVAL_SECONDS: '1', AGENTHUB_APPROVAL_INTERVAL_MS: '10'
    });
    assert.equal(result.stdout, '');
    assert.equal(server.requests.filter(request => request.path === '/permission/unattended-window').length, 122);
  } finally { await server.close(); }
});

test('backend expiry reports nobody answered rather than approval unavailable', async () => {
  const server = await startServer([
    { body: '{"decision":"ask"}' }, { body: '{"id":"expired-request"}' },
    { body: '{"decision":"expired"}' }
  ]);
  try {
    const result = await runHook(preTool(), {
      AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'interactive', AGENTHUB_APPROVAL_INTERVAL_MS: '10'
    });
    assert.equal(result.output.hookSpecificOutput.permissionDecisionReason, timedOutReason);
  } finally { await server.close(); }
});

test('an approval request names the server of a resource tool, and of no other tool', async () => {
  for (const [tool, input, body] of [
    ['read_mcp_resource', { server: 'docs', uri: 'docs://1' }, { tool: 'read_mcp_resource', input: 'Tool request', server: 'docs' }],
    ['list_mcp_resources', {}, { tool: 'list_mcp_resources', input: 'Tool request' }],
    ['mcp__docs__search', { server: 'other' }, { tool: 'mcp__docs__search', input: 'MCP tool request' }]
  ]) {
    const server = await startServer([{ body: '{"decision":"ask"}' }, { body: '{"decision":"deny"}' }]);
    try {
      await runHook(preTool(tool, input), { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_MODE: 'interactive' });
      assert.deepEqual(withoutNonce(server.requests.find(r => r.path === '/permission').body), body);
    } finally { await server.close(); }
  }
});

test('the session agent hears which request the hook waits for, and that it ended by itself (#1095)', async () => {
  const agent = await startServer(Array(9).fill({ body: '{}' }));
  const port = new URL(agent.url).port;
  for (const [last, decision] of [['{"decision":"expired"}', 'deny'], ['{"decision":"allow"}', undefined]]) {
    // At its limit it takes the request back itself. A decision of that moment still counts.
    const server = await startServer([{ body: '{"decision":"ask"}' }, { body: '{"id":"request-1"}' }, { body: '{"decision":"pending"}' }, { body: last }, { body: '{"decision":"ask"}' }]);
    agent.requests.length = 0;
    const result = await runHook(preTool(), { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_PORT: port, AGENTHUB_APPROVAL_POLLS: '1', AGENTHUB_APPROVAL_INTERVAL_MS: '10' });
    assert.equal(result.output?.hookSpecificOutput.permissionDecision, decision);
    assert.equal(server.requests[3].path, '/permission/request-1/expire');
    const told = agent.requests.map(r => JSON.parse(r.body));
    assert.deepEqual(told.map(m => [m.event, m.id, typeof m.pid, m.done]), [['approval-request', 'request-1', 'number', undefined], ['approval-request', 'request-1', 'undefined', true]]);
    await server.close();
  }
  await agent.close();
});
