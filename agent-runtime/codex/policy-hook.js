#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const { configuredServer, configuredTool } = require('../common/mcp-names');
const { endedByItself, hubError, isPassingStatus, tellAgent, waitForHub } = require('../common/hub-wait');

const MAX_STDIN_BYTES = 256 * 1024;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024;
const CALLBACK_TIMEOUT_MS = 3000;
// Below the 1860 s after which Codex ends this hook (requirements.toml): a hook that is ended gives no answer.
const STARTED = Date.now();
const HARD_END = STARTED + 1850 * 1000;
const DENY_REASON = 'Blocked by the session policy.';
const APPROVAL_TIMED_OUT = 'Nobody answered the AgentHub approval in time; tool call denied. Ask the agent to try again.';
const APPROVAL_UNAVAILABLE = 'AgentHub approval unavailable; tool call denied. Retry when approval is available.';

function emitDecision(eventName, behavior, reason = DENY_REASON) {
  if (eventName === 'PermissionRequest') {
    const decision = behavior === 'deny'
      ? { behavior: 'deny', message: reason }
      : { behavior: 'allow' };
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision }
    }));
    return;
  }
  if (behavior === 'deny') {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason
      }
    }));
  }
}

function isMcpTool(tool) {
  return typeof tool === 'string' && tool.startsWith('mcp__');
}

function failClosed(eventName = 'PreToolUse') {
  emitDecision(eventName, 'deny', APPROVAL_UNAVAILABLE);
}

async function readInput() {
  let total = 0;
  let oversized = false;
  const chunks = [];
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > MAX_STDIN_BYTES) oversized = true;
    if (!oversized) chunks.push(chunk);
  }
  if (oversized) throw new Error('input limit');
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function callbackUrl(pathname) {
  const base = process.env.AGENTHUB_CALLBACK_URL;
  const token = process.env.AGENTHUB_CALLBACK_TOKEN;
  if (!base || !token) throw new Error('callback unavailable');
  const url = new URL(`${base.replace(/\/+$/, '')}${pathname}`);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('callback unavailable');
  return { url, token };
}

async function readBoundedResponse(response) {
  if (!response.ok) throw hubError('callback rejected', isPassingStatus(response.status));
  if (!response.body) throw new Error('callback rejected');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    // A transfer that breaks off is no answer, whatever arrived of it.
    const { done, value } = await reader.read().catch(() => { throw hubError('callback broke off', true); });
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error('response limit');
    }
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// For as long as the hub may be away. The same POST can be repeated: its nonce lets the hub file it once.
const requestJson = (pathname, options) => waitForHub(() => requestJsonOnce(pathname, options), { until: HARD_END });

async function requestJsonOnce(pathname, options = {}) {
  const { url, token } = callbackUrl(pathname);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CALLBACK_TIMEOUT_MS);
  try {
    const init = {
      method: options.method || 'GET',
      headers: { 'X-Agent-Token': token },
      // A redirect is a refusal, and one that repeating does not change.
      redirect: 'manual',
      signal: controller.signal
    };
    if (options.body !== undefined) {
      const serialized = JSON.stringify(options.body);
      if (Buffer.byteLength(serialized) > MAX_REQUEST_BYTES) throw new Error('request limit');
      init.headers['Content-Type'] = 'application/json';
      init.body = serialized;
    }
    const response = await fetch(url, init).catch(() => { throw hubError('callback unreachable', true); });
    return await readBoundedResponse(response);
  } finally {
    clearTimeout(timeout);
  }
}

function parseDecision(response, allowed) {
  if (!response || typeof response !== 'object' || Array.isArray(response)
      || !allowed.includes(response.decision)) throw new Error('invalid decision');
  return response.decision;
}

async function policyDecision(tool, input) {
  const response = await requestJson('/agent-policy', {
    method: 'POST', body: { tool, input: { ...input, ...resourceServer(tool, input) } }
  });
  return parseDecision(response, ['allow', 'deny', 'ask']);
}

// The server an MCP resource tool names, for the hub's sharing policy; nothing for other tools.
function resourceServer(tool, input) {
  return ['read_mcp_resource', 'list_mcp_resources', 'list_mcp_resource_templates'].includes(tool)
    && typeof input?.server === 'string' ? { server: configuredServer(input.server) } : {};
}

function approvalDescriptor(tool) {
  if (tool === 'Bash') return 'Bash command';
  if (isMcpTool(tool)) return 'MCP tool request';
  if (tool === 'apply_patch' || tool === 'Edit' || tool === 'Write')
    return 'File change request';
  return 'Tool request';
}

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isInteger(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback;
}

async function emitApproved(tool, input, eventName) {
  try {
    const recheck = await policyDecision(tool, input);
    emitDecision(eventName, recheck === 'deny' ? 'deny' : 'allow');
  } catch {
    failClosed(eventName);
  }
}

// Native approvals are disabled, so an unavailable or unanswered backend decision must deny
// in every mode rather than silently permit a tool or wait for a second approval surface.
async function handlePermissionRequest(tool, input, eventName = 'PermissionRequest') {
  const initial = await requestJson('/permission', {
    method: 'POST', body: { tool, input: approvalDescriptor(tool), nonce: crypto.randomUUID(), ...resourceServer(tool, input) }
  });
  if (typeof initial.decision === 'string') {
    const decision = parseDecision(initial, ['allow', 'allowAlways', 'deny', 'ask']);
    if (decision === 'allow' || decision === 'allowAlways') await emitApproved(tool, input, eventName);
    else if (decision === 'deny') emitDecision(eventName, 'deny');
    else failClosed(eventName);
    return;
  }
  if (typeof initial.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(initial.id)) {
    failClosed(eventName);
    return;
  }

  // Codex kills this hook when a person interrupts the agent; the session agent then takes the request back (#1095).
  await tellAgent({ event: 'approval-request', id: initial.id, pid: process.pid });
  try {
    await waitForDecision(initial.id, tool, input, eventName);
  } finally {
    await endedByItself(initial.id);
  }
}

async function waitForDecision(id, tool, input, eventName) {
  const interactive = (process.env.AGENTHUB_MODE || 'interactive').toLowerCase() === 'interactive';
  const seconds = interactive
    ? boundedInteger(process.env.AGENTHUB_CODEX_INTERACTIVE_APPROVAL_SECONDS, 1800, 1, 1800)
    : 240;
  // A long wait for the hub shortens this one; the rest is for the policy check after the answer.
  const deadline = Math.min(Date.now() + seconds * 1000, STARTED + 1800 * 1000);
  // Keep the legacy poll override for short proofs, but use elapsed time normally so slow
  // replies and retries do not turn the interactive window into an unbounded wait.
  const polls = boundedInteger(process.env.AGENTHUB_APPROVAL_POLLS, Number.MAX_SAFE_INTEGER, 1, interactive ? 900 : 120);
  const interval = boundedInteger(process.env.AGENTHUB_APPROVAL_INTERVAL_MS, 2000, 10, 2000);
  let unanswered = false;
  for (let attempt = 0; attempt < polls && Date.now() < deadline; attempt++) {
    await new Promise(resolve => setTimeout(resolve, Math.min(interval, deadline - Date.now())));
    let response;
    try {
      response = await requestJsonOnce(`/permission/${encodeURIComponent(id)}`);
      unanswered = false;
    } catch (error) {
      // The request is filed, so the person can still answer it once the hub is back.
      if (!error.passing) throw error;
      unanswered = true;
      continue;
    }
    const decision = parseDecision(response, ['allow', 'allowAlways', 'deny', 'pending', 'expired']);
    if (decision === 'expired') {
      emitDecision(eventName, 'deny', APPROVAL_TIMED_OUT);
      return;
    }
    if (decision === 'pending') continue;
    if (decision === 'deny') emitDecision(eventName, 'deny');
    else await emitApproved(tool, input, eventName);
    return;
  }
  // Nobody can use an answer from now on. One that came in this moment still counts.
  const last = await requestJsonOnce(`/permission/${encodeURIComponent(id)}/expire`, { method: 'POST', body: {} }).catch(() => null);
  if (last?.decision === 'allow' || last?.decision === 'allowAlways') return emitApproved(tool, input, eventName);
  if (last?.decision === 'deny') return emitDecision(eventName, 'deny');
  // A healthy approval service returning pending is different from an unavailable service.
  emitDecision(eventName, 'deny', unanswered ? APPROVAL_UNAVAILABLE : APPROVAL_TIMED_OUT);
}

async function main() {
  let payload;
  try {
    payload = await readInput();
  } catch {
    failClosed();
    return;
  }

  const eventName = payload?.hook_event_name;
  // The hub's rules name a server as it is configured. Codex writes "-" as "_" here.
  const tool = typeof payload?.tool_name === 'string'
    ? configuredTool(payload.tool_name, process.env, name => name.replaceAll('-', '_')) : undefined;
  const input = payload?.tool_input;
  const decisionEvent = eventName === 'PermissionRequest' ? eventName : 'PreToolUse';
  if (!['PreToolUse', 'PermissionRequest'].includes(eventName)
      || typeof tool !== 'string' || tool.length === 0 || tool.length > 256
      || input === null || typeof input !== 'object' || Array.isArray(input)) {
    failClosed(decisionEvent);
    return;
  }

  let policy;
  try {
    policy = await policyDecision(tool, input);
  } catch {
    failClosed(eventName);
    return;
  }

  if (policy === 'deny') {
    emitDecision(eventName, 'deny');
    return;
  }
  // Full access does not raise PermissionRequest. Resolve policy questions here in every
  // mode so the Workspace is the sole approval surface and no second CLI menu can hang.
  if (eventName === 'PreToolUse') {
    if (policy === 'ask') {
      try {
        await handlePermissionRequest(tool, input, eventName);
      } catch {
        failClosed(eventName);
      }
    }
    return;
  }

  try {
    await handlePermissionRequest(tool, input);
  } catch {
    failClosed(eventName);
  }
}

main().catch(() => failClosed());
