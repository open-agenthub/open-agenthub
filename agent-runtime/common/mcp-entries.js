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
  // Not left out: the server is there, this field of it has no effect.
  approval: 'the server is connected, but its list of automatically approved tools is ignored; the approval settings of the session apply'
});
const FILE = '/tmp/agenthub-mcp-report.json';
const MAX_SERVERS = 50;

class EntryError extends Error {
  constructor(reason, message, fields = []) {
    super(message);
    this.reason = reason;
    this.fields = fields;
  }
}
function refuse(reason, message, fields) { throw new EntryError(reason, message, fields); }

// Names come from the configuration and end up in a log, a prompt and a page: one short line.
const plain = (text, limit) => String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029`"<>]+/g, ' ').trim().slice(0, limit);
const fieldNames = fields => fields.filter(field => /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(field)).slice(0, 5);

/**
 * Converts every server on its own and returns the good ones. `report` receives one line for each that
 * is left out or loses something, unless its owner switched it off with "disabled": true.
 */
function convertEach(servers, convert, report = []) {
  const out = {};
  for (const name of Object.keys(servers).sort()) {
    const add = (reason, fields = []) => report.length < MAX_SERVERS &&
      report.push({ name: plain(name, 64) || '?', reason, ...(fieldNames(fields).length ? { fields: fieldNames(fields) } : {}) });
    try {
      let entry = servers[name];
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        const { disabled, autoApprove, alwaysAllow, ...rest } = entry;
        if (disabled === true) continue;
        if (disabled !== undefined && disabled !== false) refuse('shape', '"disabled" must be a boolean', ['disabled']);
        entry = rest;
        const converted = convert(name, entry);
        // Other programs let these tools run unasked. Here a session's own settings decide that.
        const approved = Object.entries({ autoApprove, alwaysAllow }).filter(([, list]) => list !== undefined && !(Array.isArray(list) && !list.length));
        if (approved.length) add('approval', approved.map(([field]) => field));
        Object.defineProperty(out, name, { value: converted, enumerable: true, writable: true, configurable: true });
      } else refuse('shape', 'MCP server must be an object');
    } catch (error) {
      add(error instanceof EntryError ? error.reason : 'other', error instanceof EntryError ? error.fields : []);
    }
  }
  return out;
}

/** The servers of a document. Only one that is no configuration at all is still an error. */
function serversOf(document, warn = () => {}) {
  let root = document;
  if (typeof document === 'string') {
    try { root = JSON.parse(document); } catch { throw new Error('MCP configuration must be valid JSON'); }
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) throw new Error('MCP configuration must be an object');
  if (Object.keys(root).some(key => key !== 'mcpServers')) warn('ignoring everything in the MCP configuration besides mcpServers');
  if (root.mcpServers === undefined) return {};
  if (root.mcpServers === null || typeof root.mcpServers !== 'object' || Array.isArray(root.mcpServers)) throw new Error('mcpServers must be an object');
  return root.mcpServers;
}

const reportFile = env => env.AGENTHUB_MCP_REPORT_FILE || FILE;

function saveReport(report, tag, env = process.env) {
  for (const line of report) console.error(`[${tag}] MCP server "${line.name}": ${sentence(line)}`);
  try { fs.writeFileSync(reportFile(env), JSON.stringify(report), { mode: 0o600 }); } catch (error) {
    // Telling about a missing server must not be what stops the session.
    console.error(`[${tag}] could not keep the MCP report: ${error.code || 'error'}`);
  }
}

function readReport(env = process.env) {
  try {
    const report = JSON.parse(fs.readFileSync(reportFile(env), 'utf8'));
    return Array.isArray(report) ? report.filter(line => line && typeof line.name === 'string' && REASONS[line.reason]).slice(0, MAX_SERVERS) : [];
  } catch { return []; }
}

function sentence(line) {
  return REASONS[line.reason] + (line.fields?.length ? ` (${line.fields.join(', ')})` : '');
}

/** What the agent is told, or ''. */
function reportText(report) {
  const lines = report.map(line => `- ${line.name}: ${line.reason === 'approval' ? '' : 'not connected, '}${sentence(line)}`);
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

module.exports = { EntryError, REASONS, convertEach, readReport, refuse, reportText, saveReport, sendReport, serversOf };
