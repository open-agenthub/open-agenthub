'use strict';

const fs = require('node:fs');

/**
 * One MCP entry the runtime cannot use costs that server, not the session (#1012). Codex, Cursor and
 * OpenClaw refused the whole configuration and the session did not start; ordinary entries from a
 * README were enough. What was left out, and why, goes to the agent's instructions, to the hub and
 * to the pod's log. Never a value of the entry: those are where tokens stand.
 */
const REASONS = Object.freeze({
  name: 'its name may only have letters, digits, "-" and "_"',
  shape: 'the entry or one of its fields has the wrong form',
  fields: 'it has fields this agent does not support',
  both: 'it has both an address and a command',
  transport: 'its type is not supported by this agent',
  empty: 'a value in it is empty',
  variable: 'a variable in it has an invalid name',
  header: 'a header in it has an invalid name or is there twice',
  token: 'its Authorization header holds the token itself; this agent takes only "Bearer ${NAME}", the name of a session variable',
  url: 'its address is not a plain http or https address',
  other: 'this agent cannot read it',
  // Not left out: the server is there, under a name of ours or without the effect of one field.
  renamed: 'another server has its name in this session',
  approval: 'automatic approvals ignored. Session approval settings apply'
});
const FILE = '/tmp/agenthub-mcp-report.json';
const MAX_SERVERS = 50;

class EntryError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}
function refuse(reason, message) { throw new EntryError(reason, message); }

// Names come from the configuration and end up in a log, a prompt and a page: one short line.
function plain(text, limit) {
  // A split surrogate makes the hub reject the entire report, including unrelated entries.
  const line = String(text).toWellFormed().replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029`"<>]+/gu, ' ').trim();
  return Array.from(line).slice(0, limit).join('');
}

/**
 * Converts every server on its own and returns the good ones. `report` receives one line for each that
 * is left out or loses something, unless its owner switched it off with "disabled": true.
 */
function convertEach(servers, convert, report = []) {
  const out = {};
  for (const name of Object.keys(servers).sort()) {
    const add = reason => report.length < MAX_SERVERS &&
      report.push({ name: plain(name, 64) || '?', reason });
    try {
      const entry = servers[name];
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        const { disabled, autoApprove, alwaysAllow, ...rest } = entry;
        if (disabled === true) continue;
        if (disabled !== undefined && disabled !== false) refuse('shape', '"disabled" must be a boolean');
        const converted = convert(name, rest);
        // Other programs let these tools run unasked. Here a session's own settings decide that.
        if (autoApprove !== undefined || alwaysAllow !== undefined) add('approval');
        Object.defineProperty(out, name, { value: converted, enumerable: true, writable: true, configurable: true });
      } else refuse('shape', 'MCP server must be an object');
    } catch (error) {
      add(error instanceof EntryError ? error.reason : 'other');
    }
  }
  return out;
}

/** The servers of a document. Only one that is no configuration at all is still an error. */
function serversOf(document) {
  let root = document;
  if (typeof document === 'string') {
    try { root = JSON.parse(document); } catch { throw new Error('MCP configuration must be valid JSON'); }
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) throw new Error('MCP configuration must be an object');
  if (Object.keys(root).some(key => key !== 'mcpServers')) throw new Error('Unsupported top-level security configuration');
  if (root.mcpServers === undefined) return {};
  if (root.mcpServers === null || typeof root.mcpServers !== 'object' || Array.isArray(root.mcpServers)) throw new Error('mcpServers must be an object');
  return root.mcpServers;
}

const reportFile = env => env.AGENTHUB_MCP_REPORT_FILE || FILE;

/** Adds to what an earlier step of this start reported; the entrypoint removes the file of the start before. */
function saveReport(report, tag, env = process.env) {
  for (const line of report) console.error(`[${tag}] MCP server "${line.name}": ${sentence(line)}`);
  const all = [...readReport(env), ...report].filter((line, index, lines) =>
    index === lines.findIndex(other => other.name === line.name && other.reason === line.reason)).slice(0, MAX_SERVERS);
  try { fs.writeFileSync(reportFile(env), JSON.stringify(all), { mode: 0o600 }); } catch (error) {
    // Telling about a missing server must not be what stops the session.
    console.error(`[${tag}] could not keep the MCP report: ${error.code || 'error'}`);
  }
}

function readReport(env = process.env) {
  try {
    const report = JSON.parse(fs.readFileSync(reportFile(env), 'utf8'));
    return Array.isArray(report) ? report.filter(line => line && typeof line.name === 'string' && Object.hasOwn(REASONS, line.reason)).slice(0, MAX_SERVERS)
      .map(line => ({ name: plain(line.name, 64), reason: line.reason,
        ...(line.reason === 'renamed' ? { as: plain(line.as ?? '', 64), other: plain(line.other ?? '', 64) } : {}) })) : [];
  } catch { return []; }
}

function sentence(line) {
  if (line.reason === 'renamed') return `called ${line.as} in this session, because "${line.other}" has its name already`;
  return REASONS[line.reason];
}

/** What the agent is told, or ''. */
function reportText(report) {
  const lines = report.map(line => `- ${line.name}: ${['approval', 'renamed'].includes(line.reason) ? '' : 'not connected, '}${sentence(line)}`);
  return lines.length ? ['MCP servers of this session that are not as configured. If the task needs one, tell the user its name and the reason:', ...lines].join('\n') : '';
}

/** Hands the report to the hub, which may not have recorded this start yet when the first try arrives. */
async function sendReport(report, send, sleep = ms => new Promise(resolve => setTimeout(resolve, ms).unref?.())) {
  for (const delay of [0, 2_000, 5_000, 15_000, 60_000]) {
    if (delay) await sleep(delay);
    try { if (await send(report)) return true; } catch { /* The next try. */ }
  }
  return false;
}

module.exports = { EntryError, REASONS, convertEach, plain, readReport, refuse, reportText, saveReport, sendReport, serversOf };
