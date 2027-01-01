'use strict';

require('./own-home');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');

const runtimeDir = path.join(__dirname, '..', '..');
const sessionAgentDir = path.join(__dirname, '..');
const bashPath = process.platform === 'win32'
  ? 'C:\\Program Files\\Git\\bin\\bash.exe'
  : 'bash';
const hookPath = path.join('..', 'claude', 'hooks', 'mcp-policy-hook.sh');

function runtimeEnvironment(environment) {
  return {
    ...process.env,
    ...environment,
    ...(process.platform === 'win32' ? {
      AGENTHUB_NODE_BIN: '/c/Program Files/nodejs/node.exe',
      AGENTHUB_CURL_BIN: '/c/Windows/System32/curl.exe'
    } : {})
  };
}

// The hook remembers the last restriction it saw under TMPDIR; a fresh directory per run keeps
// one test's answer from deciding the next one's backend-unreachable case.
function runHook(input, environment = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bashPath, [hookPath], {
      cwd: sessionAgentDir,
      env: runtimeEnvironment({
        TMPDIR: fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-mcp-state-')),
        // An unreachable hub is retried for five minutes; approval-hook.test.js covers that.
        AGENTHUB_PERMISSION_RETRY_SECONDS: '0',
        ...environment
      }),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`hook timed out; stderr: ${stderr}`));
    }, 5000);

    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timeout);
      let output;
      try {
        output = JSON.parse(stdout);
      } catch (error) {
        reject(new Error(`invalid hook output: ${stdout}; stderr: ${stderr}`, { cause: error }));
        return;
      }
      resolve({ code, signal, output, stderr });
    });
    child.stdin.end(JSON.stringify(input));
  });
}

function startPolicyServer(response) {
  const requests = [];
  const server = createServer((request, responseStream) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push({
        method: request.method,
        path: request.url,
        token: request.headers['x-agent-token'],
        body: JSON.parse(body)
      });
      responseStream.writeHead(response.status || 200, { 'Content-Type': 'application/json' });
      if (request.url === '/mcp-policy') responseStream.end(response.body);
      // What the backend answers a permission request with. "allow" is what an
      // auto-approving session returns on the first POST, without creating a request row.
      else if (request.url === '/permission') responseStream.end(response.permission || '{}');
      else responseStream.end('{}');
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, process.platform === 'win32' ? '0.0.0.0' : '127.0.0.1', () => {
      const { port } = server.address();
      const host = '127.0.0.1';
      resolve({
        requests,
        url: `http://${host}:${port}`,
        close: () => new Promise(closeResolve => server.close(closeResolve))
      });
    });
  });
}

function createApprovalHook() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-approval-'));
  const scriptPath = path.join(directory, 'approval-hook.sh');
  fs.writeFileSync(scriptPath, `#!/usr/bin/env bash
payload="$(cat)"
"\${AGENTHUB_CURL_BIN:-curl}" -fsS -X POST \\
  -H "X-Agent-Token: \${AGENTHUB_CALLBACK_TOKEN:-}" \\
  -H 'Content-Type: application/json' \\
  --data "$payload" "\${AGENTHUB_CALLBACK_URL}/permission" >/dev/null
printf '%s\\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"approval"}}'
`);
  fs.chmodSync(scriptPath, 0o755);
  return process.platform === 'win32'
    ? `/${scriptPath[0].toLowerCase()}${scriptPath.slice(2).replaceAll('\\', '/')}`
    : scriptPath;
}

function renderSettings(mode) {
  const result = require('node:child_process').spawnSync(
    bashPath,
    [hookPath, '--settings'],
    {
      encoding: 'utf8',
      cwd: sessionAgentDir,
      env: runtimeEnvironment({
        AGENTHUB_MODE: mode,
        AGENTHUB_RUNTIME: '/opt/session-agent/claude/hooks'
      })
    }
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function closedServerUrl() {
  const server = await startPolicyServer({ body: JSON.stringify({ restricted: false, decision: 'allow' }) });
  await server.close();
  return server.url;
}

test('MCP policy denies a blocked MCP tool', async () => {
  const server = await startPolicyServer({
    body: JSON.stringify({ restricted: true, decision: 'deny' })
  });

  try {
    const result = await runHook(
      { tool_name: 'mcp__server__tool' },
      { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'callback-token' }
    );

    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(result.output.hookSpecificOutput.permissionDecisionReason,
      'Blocked by the session MCP sharing policy');
    assert.deepEqual(server.requests, [{
      method: 'POST',
      path: '/mcp-policy',
      token: 'callback-token',
      body: { tool: 'mcp__server__tool', server: '' }
    }]);
  } finally {
    await server.close();
  }
});

// An answer with the decision alone still decides the call; "restricted" is optional to the hook.
test('MCP policy denies on a decision-only deny', async () => {
  const server = await startPolicyServer({ body: JSON.stringify({ decision: 'deny' }) });
  try {
    const result = await runHook({ tool_name: 'mcp__server__tool', tool_input: {} }, {
      AGENTHUB_CALLBACK_URL: server.url,
      AGENTHUB_CALLBACK_TOKEN: 'callback-token',
      AGENTHUB_APPROVAL_HOOK: createApprovalHook()
    });
    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(server.requests.map(request => request.path), ['/mcp-policy']);
  } finally {
    await server.close();
  }
});

test('MCP policy remembers a restriction for a later unreachable backend', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-mcp-state-'));
  const server = await startPolicyServer({ body: JSON.stringify({ restricted: true, decision: 'allow' }) });
  const environment = {
    AGENTHUB_CALLBACK_URL: server.url,
    AGENTHUB_CALLBACK_TOKEN: 'callback-token',
    AGENTHUB_APPROVAL_HOOK: createApprovalHook(),
    AGENTHUB_MCP_POLICY: '0',
    TMPDIR: state
  };
  const first = await runHook({ tool_name: 'mcp__server__tool', tool_input: {} }, environment);
  await server.close();
  assert.equal(first.output.hookSpecificOutput.permissionDecision, 'ask');
  assert.equal(fs.readFileSync(path.join(state, 'agenthub-mcp-policy-restricted'), 'utf8'), '1');

  const second = await runHook({ tool_name: 'mcp__server__tool', tool_input: {} }, environment);
  assert.equal(second.output.hookSpecificOutput.permissionDecision, 'deny');
});

test('a deleted state file does not lift the restriction the pod started with', async () => {
  const result = await runHook({ tool_name: 'mcp__server__tool', tool_input: {} }, {
    AGENTHUB_CALLBACK_URL: await closedServerUrl(),
    AGENTHUB_CALLBACK_TOKEN: 'callback-token',
    AGENTHUB_APPROVAL_HOOK: createApprovalHook(),
    AGENTHUB_MCP_POLICY: '1'
  });
  assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
});

test('MCP policy hands an unrestricted response to the approval hook', async () => {
  const server = await startPolicyServer({
    body: JSON.stringify({ restricted: false, decision: 'allow' })
  });

  try {
    const result = await runHook(
      { tool_name: 'mcp__server__tool' },
      {
        AGENTHUB_CALLBACK_URL: server.url,
        AGENTHUB_CALLBACK_TOKEN: 'callback-token',
        AGENTHUB_APPROVAL_HOOK: createApprovalHook()
      }
    );

    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'ask');
    assert.equal(server.requests[0].body.tool, 'mcp__server__tool');
    assert.deepEqual(server.requests.map(request => request.path), ['/mcp-policy', '/permission']);
  } finally {
    await server.close();
  }
});

test('MCP policy fails closed when the endpoint fails and a policy is configured', async () => {
  const result = await runHook(
    { tool_name: 'mcp__server__tool' },
    {
      AGENTHUB_CALLBACK_URL: await closedServerUrl(),
      AGENTHUB_CALLBACK_TOKEN: 'callback-token',
      AGENTHUB_MCP_POLICY: '1'
    }
  );

  assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(result.output.hookSpecificOutput.permissionDecisionReason,
    'Blocked by the session MCP sharing policy');
});

test('MCP policy falls through to approval when the endpoint fails without a policy', async () => {
  const result = await runHook(
    { tool_name: 'mcp__server__tool' },
    {
      AGENTHUB_CALLBACK_URL: await closedServerUrl(),
      AGENTHUB_CALLBACK_TOKEN: 'callback-token',
      AGENTHUB_APPROVAL_HOOK: createApprovalHook()
    }
  );

  assert.equal(result.output.hookSpecificOutput.permissionDecision, 'ask');
});

test('MCP policy leaves non-MCP tools to the approval hook without a policy check', async () => {
  const server = await startPolicyServer({
    body: JSON.stringify({ restricted: true, decision: 'deny' })
  });

  try {
    const result = await runHook(
      { tool_name: 'Read' },
      {
        AGENTHUB_CALLBACK_URL: server.url,
        AGENTHUB_CALLBACK_TOKEN: 'callback-token',
        AGENTHUB_MCP_POLICY: '1',
        AGENTHUB_APPROVAL_HOOK: createApprovalHook()
      }
    );

    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'ask');
    // The sharing policy covers MCP tools only; a built-in must not be routed past it.
    assert.deepEqual(server.requests.map(request => request.path), ['/permission']);
  } finally {
    await server.close();
  }
});

test('MCP policy denies before interactive approval can be requested', async () => {
  const server = await startPolicyServer({
    body: JSON.stringify({ restricted: true, decision: 'deny' })
  });

  try {
    const result = await runHook(
      { tool_name: 'mcp__server__tool' },
      {
        AGENTHUB_CALLBACK_URL: server.url,
        AGENTHUB_CALLBACK_TOKEN: 'callback-token',
        AGENTHUB_MODE: 'interactive',
        AGENTHUB_APPROVAL_HOOK: createApprovalHook()
      }
    );

    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(server.requests.map(request => request.path), ['/mcp-policy']);
  } finally {
    await server.close();
  }
});

test('MCP policy delegates allowed interactive calls to approval after policy', async () => {
  const server = await startPolicyServer({
    body: JSON.stringify({ restricted: true, decision: 'allow' })
  });

  try {
    const result = await runHook(
      { tool_name: 'mcp__server__tool' },
      {
        AGENTHUB_CALLBACK_URL: server.url,
        AGENTHUB_CALLBACK_TOKEN: 'callback-token',
        AGENTHUB_MODE: 'interactive',
        AGENTHUB_APPROVAL_HOOK: createApprovalHook()
      }
    );

    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'ask');
    assert.deepEqual(server.requests.map(request => request.path), ['/mcp-policy', '/permission']);
  } finally {
    await server.close();
  }
});

// Unattended modes used to register the MCP matcher alone. Auto-approve is answered by the
// backend's /permission endpoint and nothing but pretooluse-hook.sh calls it, so leaving the
// built-in matcher out made the session flag unreachable: an autonomous run stalled on its
// first Bash, WebFetch or WebSearch call with "requires approval" and nobody to ask.
// #343: PermissionRequest opens an AskUserQuestion for the Workspace and PostToolUse closes it.
test('settings report a question opening and being answered to the session agent', () => {
  const settings = renderSettings('interactive');
  const fleet = entry => entry.hooks.some(hook => hook.command.includes('common/fleet-turn-hook.mjs'));
  assert.ok(settings.hooks.PermissionRequest.some(fleet));
  assert.deepEqual(settings.hooks.PostToolUse.filter(fleet).map(entry => entry.matcher), ['^AskUserQuestion$']);
});

// Claude Code 2.1.318's resource tools read from an MCP server under their own names. They go to
// the policy hook with the server they name, and never to the approval hook alone.
test('resource tools are routed to the policy with their server', async () => {
  const settings = renderSettings('interactive');
  const [policy, approval] = settings.hooks.PreToolUse.map(entry => new RegExp(entry.matcher));
  // The aliases too: Claude Code matches hooks against them as well.
  for (const tool of ['ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool', 'ListMcpResources', 'ReadMcpResource', 'ReadMcpResourceDir', 'mcp__a__b']) {
    assert.ok(policy.test(tool) && !approval.test(tool), tool);
  }
  for (const tool of ['Bash', 'Read', 'WebFetch']) assert.ok(!policy.test(tool) && approval.test(tool), tool);

  const server = await startPolicyServer({ body: JSON.stringify({ restricted: true, decision: 'deny' }) });
  try {
    const result = await runHook({ tool_name: 'ReadMcpResourceTool', tool_input: { server: 'ops.tools', uri: 'secret://token' } }, {
      AGENTHUB_CALLBACK_URL: server.url,
      AGENTHUB_CALLBACK_TOKEN: 'callback-token',
      AGENTHUB_APPROVAL_HOOK: createApprovalHook()
    });
    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(server.requests.map(request => request.body), [{ tool: 'ReadMcpResourceTool', server: 'ops.tools' }]);
  } finally {
    await server.close();
  }
});

test('MCP policy settings register both matchers in every mode', () => {
  for (const mode of ['interactive', 'autonomous', 'scheduled']) {
    const settings = renderSettings(mode);

    assert.equal(settings.hooks.Notification.length, 1);
    assert.deepEqual(settings.hooks.PreToolUse, [
      {
        matcher: '^(mcp__|ListMcpResources|ReadMcpResource)',
        hooks: [{
          type: 'command',
          command: '/opt/session-agent/claude/hooks/mcp-policy-hook.sh',
          // Has to outlast the approval hook's poll window, which this script delegates to.
          timeout: 1900
        }]
      },
      {
        matcher: '^(?!mcp__|ListMcpResources|ReadMcpResource)',
        hooks: [{
          type: 'command',
          command: '/opt/session-agent/claude/hooks/pretooluse-hook.sh',
          timeout: 1900
        }]
      }
    ], mode);
  }
});

test('an unattended built-in call is auto-approved through the real approval hook', async () => {
  const server = await startPolicyServer({
    body: JSON.stringify({ restricted: false, decision: 'allow' }),
    permission: JSON.stringify({ decision: 'allow' })
  });

  try {
    // No AGENTHUB_APPROVAL_HOOK: this exercises pretooluse-hook.sh itself, so the chain the
    // bug ran through end to end -- settings matcher, policy hook, approval hook, backend.
    const result = await runHook(
      { tool_name: 'WebFetch', tool_input: { url: 'https://example.com' } },
      {
        AGENTHUB_CALLBACK_URL: server.url,
        AGENTHUB_CALLBACK_TOKEN: 'callback-token',
        AGENTHUB_MODE: 'autonomous'
      }
    );

    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'allow');
    assert.deepEqual(server.requests.map(request => request.path), ['/permission']);
    assert.equal(server.requests[0].body.tool, 'WebFetch');
  } finally {
    await server.close();
  }
});

// #252: a question needs no one's permission. Asking the hub made it an approval request the
// person had to grant before the question itself appeared.
test('AskUserQuestion is allowed without filing an approval request', async () => {
  const server = await startPolicyServer({
    body: JSON.stringify({ restricted: false, decision: 'allow' }),
    permission: JSON.stringify({ id: 'req-1' })
  });

  try {
    const result = await runHook(
      { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which target?', options: [] }] } },
      { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'callback-token', AGENTHUB_MODE: 'interactive' }
    );

    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'allow');
    assert.deepEqual(server.requests, []);
  } finally {
    await server.close();
  }
});

// Only the call's own tool name counts. A text match on the payload let any tool whose input
// carries "tool_name":"AskUserQuestion" skip the approval it needs.
test('a tool whose input names AskUserQuestion still asks for approval', async () => {
  const server = await startPolicyServer({
    body: JSON.stringify({ restricted: false, decision: 'allow' }),
    permission: JSON.stringify({ decision: 'deny' })
  });

  try {
    const env = { AGENTHUB_CALLBACK_URL: server.url, AGENTHUB_CALLBACK_TOKEN: 'callback-token', AGENTHUB_MODE: 'interactive' };
    const mcp = await runHook({ tool_name: 'mcp__server__tool', tool_input: { tool_name: 'AskUserQuestion', target: 'x' } }, env);
    const bash = await runHook({ tool_name: 'Bash', tool_input: { command: 'echo \'{"tool_name":"AskUserQuestion"}\' > /dev/null' } }, env);

    assert.equal(mcp.output.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(bash.output.hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(server.requests.map(request => [request.path, request.body.tool]).filter(([p]) => p === '/permission'),
      [['/permission', 'mcp__server__tool'], ['/permission', 'Bash']]);
  } finally {
    await server.close();
  }
});

test('an unattended MCP call is auto-approved after the sharing policy allows it', async () => {
  const server = await startPolicyServer({
    body: JSON.stringify({ restricted: true, decision: 'allow' }),
    permission: JSON.stringify({ decision: 'allow' })
  });

  try {
    const result = await runHook(
      { tool_name: 'mcp__server__tool' },
      {
        AGENTHUB_CALLBACK_URL: server.url,
        AGENTHUB_CALLBACK_TOKEN: 'callback-token',
        AGENTHUB_MODE: 'autonomous'
      }
    );

    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'allow');
    assert.deepEqual(server.requests.map(request => request.path), ['/mcp-policy', '/permission']);
  } finally {
    await server.close();
  }
});

test('an unattended call stays blocked when the sharing policy denies it', async () => {
  const server = await startPolicyServer({
    body: JSON.stringify({ restricted: true, decision: 'deny' }),
    permission: JSON.stringify({ decision: 'allow' })
  });

  try {
    const result = await runHook(
      { tool_name: 'mcp__server__tool' },
      {
        AGENTHUB_CALLBACK_URL: server.url,
        AGENTHUB_CALLBACK_TOKEN: 'callback-token',
        AGENTHUB_MODE: 'autonomous'
      }
    );

    // Auto-approve answers permission requests; it does not widen the MCP sharing policy.
    assert.equal(result.output.hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(server.requests.map(request => request.path), ['/mcp-policy']);
  } finally {
    await server.close();
  }
});

test('MCP policy hook is copied into the Claude runtime image and made executable', () => {
  const dockerfile = fs.readFileSync(path.join(runtimeDir, 'claude', 'Dockerfile'), 'utf8');

  assert.ok(dockerfile.includes('COPY claude /opt/session-agent/claude'));
  assert.ok(dockerfile.includes('/opt/session-agent/claude/hooks/mcp-policy-hook.sh'));
});

// The policy hook execs the approval hook directly, so the approval hook has to carry the
// executable bit in the repository and not only via the Dockerfile's chmod. Windows does not
// model the bit at all, so a checkout there cannot catch this: it surfaced as
// "pretooluse-hook.sh: Permission denied" on Linux CI only.
test('both Claude hooks are executable in the repository, not just in the image', () => {
  const listed = require('node:child_process').spawnSync(
    'git', ['ls-files', '-s', 'agent-runtime/claude/hooks'],
    { encoding: 'utf8', cwd: path.join(runtimeDir, '..') }
  );
  if (listed.status !== 0) {
    assert.fail(`cannot read git file modes: ${listed.stderr || listed.error}`);
  }

  const modes = Object.fromEntries(listed.stdout.trim().split('\n').map(line => {
    const [mode, , , file] = line.split(/[\s\t]+/);
    return [path.basename(file), mode];
  }));

  assert.equal(modes['mcp-policy-hook.sh'], '100755');
  assert.equal(modes['pretooluse-hook.sh'], '100755');
});
