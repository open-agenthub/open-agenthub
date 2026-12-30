'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * The short "what this platform gives you" note every runtime puts in front of the owner's own
 * system prompt (#585).
 *
 * Without it a fresh session sees, at best, bare tool names: Claude Code and Codex defer MCP tool
 * schemas until searched for, so an agent asked to "log in to the dashboard" or "use my API key"
 * did not know a browser or secret_request existed and asked the user to paste a password
 * instead. The servers' own MCP `instructions` say the same at greater length, but only CLIs that
 * read them see them; this block reaches all five.
 *
 * A server is listed only when this session really has it, decided exactly the way the
 * entrypoints decide whether to register it: its enabling flag (which mcp-startup-policy.js has
 * already turned off for a server the MCP sharing policy blocks, #516) and its module being
 * shipped in this image. A custom image may omit a server.
 * Naming a tool the agent cannot call would send it looking for one, which is worse than
 * the silence this replaces. The blocked list is checked here as well, so a server blocked by
 * policy stays out even if a future entrypoint sets its flag after the policy ran.
 *
 * The wording is kept to a few lines on purpose: it is paid for in tokens on every turn of
 * every session.
 */
const SERVERS = [
  {
    name: 'agenthub_browser', dir: 'browser', flag: 'AGENTHUB_BROWSER_ENABLED',
    lines: () => ['- agenthub_browser: a real browser the user watches live. Use it for any web page, '
      + 'sign-in or check of a UI you built (browser_navigate starts it; then browser_snapshot, '
      + 'browser_click, browser_type, browser_screenshot).']
  },
  {
    name: 'agenthub_sessions', dir: 'sessions', flag: 'AGENTHUB_SPAWN_MCP_ENABLED',
    lines: env => [
      '- agenthub_sessions: need a credential? Call secret_request; never ask the user to paste a '
        + 'secret into the conversation. secrets_list shows the ones you already have. Need a person '
        + 'to decide (approve, choose, confirm)? Call decision_request; it reaches them wherever they '
        + 'are and returns the answer. agent_send/'
        + 'agent_inbox message other agents; session_create starts a child session.',
      ...(env.AGENTHUB_CONTAINERS_ENABLED === '1'
        ? ['  container_run starts a service container (a database, a cache) next to this session.']
        : [])
    ]
  },
  {
    name: 'agenthub_files', dir: 'files', flag: 'AGENTHUB_FILES_MCP_ENABLED',
    lines: () => ['- agenthub_files: present_file shows a result (image, PDF, page, document) to the '
      + 'user; upload_file keeps a file in the session\'s Files; read_file fetches one the user added.']
  },
  {
    name: 'agenthub_network', dir: 'network', flag: 'AGENTHUB_NETWORK_MCP_ENABLED',
    lines: () => ['- agenthub_network: only HTTP(S), SSH and DNS leave this pod. port_request opens a '
      + 'port: egress for another outside service, browser_to_agent so the browser can open a '
      + 'server you run here.']
  }
];

const HEADING = '# AgentHub session';
const INTRO = 'This session runs on AgentHub. These built-in tools are connected now; use them '
  + 'without waiting to be told:';

function blockedServers(env) {
  try {
    const blocked = JSON.parse(env.AGENTHUB_BLOCKED_MCP_SERVERS || '[]');
    return new Set(Array.isArray(blocked) ? blocked : []);
  } catch {
    // mcp-startup-policy.js has already refused to start the pod on a malformed list.
    return new Set();
  }
}

function enabledServers(env = process.env, runtimeDir = env.RUNTIME || '/opt/session-agent') {
  const blocked = blockedServers(env);
  return SERVERS.filter(server => env[server.flag] === '1'
    && !blocked.has(server.name)
    && fs.existsSync(path.join(runtimeDir, server.dir, 'server.mjs')));
}

/** The capability block for this session, or '' when it has none of the built-in servers. */
function capabilityBlock(env = process.env, runtimeDir) {
  const servers = enabledServers(env, runtimeDir);
  if (!servers.length) return '';
  return [HEADING, INTRO, ...servers.flatMap(server => server.lines(env))].join('\n');
}

/**
 * The capability block followed by the owner's own system prompt.
 *
 * The owner's text comes last and is never edited: where the two disagree, the later and more
 * specific instruction is the one a model follows, and an owner who writes "do not use the
 * browser" must win over a platform default.
 */
function sessionSystemPrompt(env = process.env, runtimeDir) {
  const own = typeof env.AGENTHUB_SYSTEM_PROMPT === 'string' ? env.AGENTHUB_SYSTEM_PROMPT.trim() : '';
  const block = capabilityBlock(env, runtimeDir);
  if (!block) return own;
  if (!own) return block;
  return `${block}\n\n# Instructions from the session owner\n\n${own}`;
}

module.exports = { SERVERS, capabilityBlock, enabledServers, sessionSystemPrompt };
