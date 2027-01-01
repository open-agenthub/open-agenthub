import crypto from 'node:crypto';
import hubWait from '../common/hub-wait.js';
import mcpNames from '../common/mcp-names.js';

const { endedByItself, hubError, isPassingStatus, tellAgent, waitForHub } = hubWait;

/**
 * The decision logic behind policy-plugin.mjs, kept apart so it can be tested on its own.
 *
 * AgentHub's approval gate for OpenCode, registered from the managed config (see
 * managed-config.js) so the agent cannot remove it.
 *
 * `tool.execute.before` and not `permission.ask`: the latter is declared in the plugin types of
 * 1.18.x but nothing calls it, so a gate built on it never runs. `tool.execute.before` fires for
 * every tool call before OpenCode evaluates its own permission rules, and a throw there fails the
 * call with the thrown message — which the model sees and works around, like a denied hook in the
 * other runtimes. Verified against the pinned CLI with a mock model: a throw blocked a bash call and
 * the turn went on to its final answer.
 *
 * The decision itself follows Codex's policy hook: ask /agent-policy, and when that says "ask",
 * create a /permission request and poll it. The session's auto-approve flag is read by the backend
 * on every call, so it can be toggled while the session runs.
 */

const DENY_REASON = 'Blocked by the session policy.';
const CALLBACK_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 16 * 1024;

// Conversation bookkeeping with no effect outside the session. Claude and Codex have no
// equivalent that reaches their hooks as a separate call, and putting an approval question in
// front of "update the todo list" would only teach people to click allow without reading.
const UNGATED = new Set(['todowrite', 'todoread', 'question', 'invalid']);

// OpenCode's built-in tools under the names the hub's policy already uses for Claude and Codex,
// so one allow list ("Read", "Edit", commands for Bash) means the same thing for every agent.
const TOOL_NAMES = Object.freeze({
  bash: 'Bash',
  read: 'Read',
  edit: 'Edit',
  multiedit: 'Edit',
  patch: 'Edit',
  apply_patch: 'Edit',
  write: 'Write',
  glob: 'Glob',
  grep: 'Grep',
  list: 'LS',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
  codesearch: 'CodeSearch',
  task: 'Task',
  skill: 'Skill',
  lsp: 'LSP',
  batch: 'Batch'
});

const RESOURCE_TOOLS = ['read_mcp_resource', 'list_mcp_resources', 'list_mcp_resource_templates'];

/** OpenCode's own tools whose name could also be a server and its tool. */
export const JOINED_BUILTINS = [...Object.keys(TOOL_NAMES), ...RESOURCE_TOOLS].filter(name => name.includes('_'));

function isInteractive(env) {
  return (env.AGENTHUB_MODE || 'interactive').toLowerCase() === 'interactive';
}

/** A server name the way OpenCode writes it in front of a tool. */
export const cleanName = name => name.replace(/[^A-Za-z0-9_-]/g, '_');

/**
 * The hub's names and policy input for one OpenCode tool call. MCP tools reach OpenCode as
 * `<server>_<tool>`; they become `mcp__<server>__<tool>` so the MCP sharing policy and the MCP
 * allow list match them exactly as they do for Claude.
 *
 * The joined name does not say where the server ends: `a_b_run` is `b_run` of `a` or `run` of
 * `a_b`. OpenCode does not say which it is, so every reading is returned
 * and the gate holds the call to all of them.
 *
 * `configured` gives the name the hub's rules have for a server that is called something else here.
 */
export function hubTools(tool, args, servers = [], configured = name => name) {
  const readings = [];
  if (RESOURCE_TOOLS.includes(tool)) {
    readings.push({ name: tool, input: typeof args?.server === 'string' ? { ...args, server: configured(args.server) } : args || {} });
  } else if (tool === 'bash') {
    const command = args && typeof args.command === 'string' ? args.command : '';
    readings.push({ name: 'Bash', input: { command } });
  } else if (Object.hasOwn(TOOL_NAMES, tool)) readings.push({ name: TOOL_NAMES[tool], input: {} });
  for (const server of [...servers].sort((a, b) => b.length - a.length)) {
    const prefix = cleanName(server) + '_';
    if (tool.startsWith(prefix) && tool.length > prefix.length) {
      readings.push({ name: 'mcp__' + configured(cleanName(server)) + '__' + tool.slice(prefix.length), input: {} });
    }
  }
  return readings.length ? readings : [{ name: tool, input: {} }];
}

/** What an allow list lacks for a tool whose name fits several servers. Nothing for what the sharing policy blocks. */
function missingEntry({ name }, readings, reason) {
  if (readings.length < 2 || !name.startsWith('mcp__') || /sharing policy/.test(reason || '')) return '';
  return ` Its name fits more than one MCP server: also allow ${name}, or rename one of the servers.`;
}

/** The server an MCP resource tool names, for the hub's sharing policy; nothing for other tools. */
function resourceServer(name, input) {
  return RESOURCE_TOOLS.includes(name) && typeof input?.server === 'string' ? { server: input.server } : {};
}

function approvalDescriptor(name) {
  if (name === 'Bash') return 'Bash command';
  if (name.startsWith('mcp__')) return 'MCP tool request';
  if (name === 'Edit' || name === 'Write') return 'File change request';
  return 'Tool request';
}

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isInteger(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback;
}

export function createGate({ env = process.env, fetchImpl = globalThis.fetch,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), servers = [] } = {}) {

  async function request(pathname, options = {}) {
    const base = env.AGENTHUB_CALLBACK_URL;
    const token = env.AGENTHUB_CALLBACK_TOKEN;
    if (!base || !token) throw new Error('callback unavailable');
    const url = new URL(base.replace(/\/+$/, '') + pathname);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('callback unavailable');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CALLBACK_TIMEOUT_MS);
    try {
      const init = { method: options.method || 'GET', headers: { 'X-Agent-Token': token },
        redirect: 'manual', signal: controller.signal };
      if (options.body !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(options.body);
      }
      const response = await fetchImpl(url, init).catch(() => { throw hubError('callback unreachable', true); });
      if (!response || !response.ok) throw hubError('callback rejected', isPassingStatus(response?.status));
      // A transfer that breaks off is no answer, whatever arrived of it.
      const text = await response.text().catch(() => { throw hubError('callback broke off', true); });
      if (text.length > MAX_RESPONSE_BYTES) throw new Error('response limit');
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
    }
  }

  // For as long as the hub may be away. The same POST can be repeated: its nonce lets the hub file it once.
  const patient = (pathname, options, turn) => waitForHub(() => {
    if (turn?.over) throw new Error('interrupted');
    return request(pathname, options);
  }, { env, fetchImpl, sleep });

  // The turn of each OpenCode session that waits for an answer. OpenCode does not end a waiting plugin when a person
  // interrupts the turn, it only reports the session as idle (#1095). A sub-agent has a session of its own.
  const turns = new Map();

  function decision(response, allowed) {
    if (!response || typeof response !== 'object' || !allowed.includes(response.decision)) {
      throw new Error('invalid decision');
    }
    return response.decision;
  }

  async function policy(name, input, turn) {
    const response = await patient('/agent-policy', { method: 'POST', body: { tool: name, input } }, turn);
    const verdict = decision(response, ['allow', 'deny', 'ask']);
    // The person can interrupt the call while the hub answers. Then no answer lets it run any more.
    if (turn.over) throw new Error('interrupted');
    return { verdict, reason: response.reason };
  }

  // What one server is allowed must not cover another: one "deny" denies, one "ask" asks.
  async function judge(readings, turn) {
    const asked = [];
    for (const reading of readings) {
      const { verdict, reason } = await policy(reading.name, reading.input, turn);
      if (verdict === 'deny') return { denied: true, hint: missingEntry(reading, readings, reason) };
      if (verdict === 'ask') asked.push(reading);
    }
    return { denied: false, asked };
  }

  // An approval only stands if the policy still does not deny the call: the MCP sharing policy can
  // change while someone is deciding, and it is a hard deny either way.
  async function approved(readings, turn) {
    return !(await judge(readings, turn)).denied;
  }

  async function askPermission({ name, input }, readings, turn) {
    const initial = await patient('/permission', {
      method: 'POST', body: { tool: name, input: approvalDescriptor(name), nonce: crypto.randomUUID(), ...resourceServer(name, input) }
    }, turn);
    if (typeof initial.decision === 'string') {
      const answer = decision(initial, ['allow', 'allowAlways', 'deny', 'ask']);
      return (answer === 'allow' || answer === 'allowAlways') && await approved(readings, turn);
    }
    if (typeof initial.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(initial.id)) return false;

    // The session agent takes the request back should the whole CLI end.
    await tellAgent({ event: 'approval-request', id: initial.id, pid: process.pid }, env, fetchImpl);
    try {
      return await waitForDecision(initial.id, readings, turn);
    } finally {
      await endedByItself(initial.id, env, fetchImpl, sleep);
    }
  }

  async function waitForDecision(requestId, readings, turn) {
    // Someone at the session can take their time; an unattended run that nobody answers should
    // not hold its pod for half an hour. Same windows as Claude's hook and Codex's, respectively.
    const interval = boundedInteger(env.AGENTHUB_APPROVAL_INTERVAL_MS, 2000, 10, 5000);
    const windowMs = isInteractive(env)
      ? boundedInteger(env.AGENTHUB_PERMISSION_POLL_SECONDS, 1740, 1, 1740) * 1000
      : boundedInteger(env.AGENTHUB_APPROVAL_POLLS, 120, 1, 120) * interval;
    const id = encodeURIComponent(requestId);
    for (let waited = 0; waited < windowMs; waited += interval) {
      await Promise.race([sleep(interval), turn.ended]);
      if (turn.over) {
        // The call is gone, and so is the use of an answer.
        await waitForHub(() => request('/permission/' + id + '/expire?interrupted=true', { method: 'POST' }), { env, fetchImpl, sleep }).catch(() => {});
        return false;
      }
      let answer;
      try {
        answer = decision(await request('/permission/' + id), ['allow', 'allowAlways', 'deny', 'pending', 'expired']);
      } catch (error) {
        // The request is filed, so a person can still answer it once the hub is back. A refusal or an
        // answer that is none stays that way, and asking on would only hold the turn for the whole window.
        if (!error.passing) return false;
        continue;
      }
      if (answer === 'pending') continue;
      return (answer === 'allow' || answer === 'allowAlways') && await approved(readings, turn);
    }
    // Gave up: expire the request so the chat prompt is defused. A click that won the race
    // against the expiry is still honoured.
    try {
      const last = await request('/permission/' + id + '/expire', { method: 'POST' });
      return (last.decision === 'allow' || last.decision === 'allowAlways') && await approved(readings, turn);
    } catch {
      return false;
    }
  }

  /** Resolves when the call may run; throws with the reason the model will see otherwise. */
  async function gate(tool, args, sessionID = '') {
    if (typeof tool !== 'string' || !tool || tool.length > 256) throw new Error(DENY_REASON);
    if (UNGATED.has(tool)) return;
    const turn = turnOf(sessionID);
    let names = [];
    // Only a name with "_" can be an MCP tool.
    if (tool.includes('_')) {
      try {
        names = typeof servers === 'function' ? await servers() : servers;
      } catch {
        throw new Error('This tool was not run: the list of MCP servers could not be read, so its policy is unknown. Restart the session if this stays.');
      }
    }
    const readings = hubTools(tool, args, names, name => mcpNames.configuredServer(name, env));
    // Every path without an answer ends in a denial. OpenCode's own rules are set to allow, so
    // there is no prompt behind this one to fall back on — not even in an interactive session.
    let verdict;
    try {
      verdict = await judge(readings, turn);
    } catch {
      throw new Error(DENY_REASON + ' The approval service could not be reached.');
    }
    if (verdict.denied) throw new Error(DENY_REASON + verdict.hint);
    // One request for each reading, so an "always allow" is stored for that reading alone.
    for (const reading of verdict.asked) {
      let ok = false;
      try {
        ok = await askPermission(reading, readings, turn);
      } catch {
        ok = false;
      }
      // Also for an interruption after the last policy check, while the session agent hears that this wait is over.
      if (!ok || turn.over) throw new Error(DENY_REASON + ' The request was not approved.');
    }
  }

  function turnOf(sessionID) {
    let turn = turns.get(sessionID);
    if (!turn) {
      turn = { over: false };
      turn.ended = new Promise(resolve => { turn.end = () => { turn.over = true; resolve(); }; });
      turns.set(sessionID, turn);
    }
    return turn;
  }

  /** No call of this session's turn waits any longer. The next one starts anew. */
  gate.turnEnded = sessionID => {
    turns.get(sessionID)?.end();
    turns.delete(sessionID);
  };
  return gate;
}
