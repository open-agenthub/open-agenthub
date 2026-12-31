'use strict';

const fs = require('node:fs');
const { convertEach, refuse, saveReport, serversOf } = require('../common/mcp-entries');

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const SERVER_FIELDS = new Set([
  'type', 'command', 'args', 'env', 'url', 'headers', 'envHeaders',
  'bearerTokenEnvVar', 'enabled', 'enabledTools', 'disabledTools'
]);

function record(value, label) {
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    refuse('shape', label + ' must be an object');
  }
  return value;
}

function stringValue(value, label) {
  if (typeof value !== 'string') refuse('shape', label + ' must be a string');
  if (value.length === 0) refuse('empty', label + ' must not be empty');
  return value;
}

function stringArray(value, label) {
  if (!Array.isArray(value)) refuse('shape', label + ' must be an array');
  const result = value.map(item => stringValue(item, label + ' item'));
  if (new Set(result).size !== result.length) refuse('shape', label + ' contains duplicate values');
  return result;
}

// Unlike a list of tools, arguments repeat: "--header", "A", "--header", "B".
function argumentList(value) {
  if (!Array.isArray(value)) refuse('shape', 'args must be an array');
  return value.map(item => { if (typeof item !== 'string') refuse('shape', 'args must be strings'); return item; });
}

function envName(value, label) {
  if (typeof value !== 'string' || !ENV_NAME.test(value)) refuse('variable', label + ' must be an environment variable name');
  return value;
}

function quoted(value) { return JSON.stringify(value); }
function array(values) { return '[' + values.map(quoted).join(', ') + ']'; }
function inlineTable(values) {
  return '{ ' + Object.keys(values).sort().map(key => quoted(key) + ' = ' + quoted(values[key])).join(', ') + ' }';
}

function convertServer(name, input) {
  if (!SERVER_NAME.test(name)) refuse('name', 'Invalid server name');
  const server = record(input, 'MCP server');
  const unknown = Object.keys(server).filter(key => !SERVER_FIELDS.has(key));
  if (unknown.length) refuse('fields', 'Unsupported MCP server field', unknown);

  const hasCommand = server.command !== undefined;
  const hasUrl = server.url !== undefined;
  if (hasCommand && hasUrl) refuse('both', 'MCP server is ambiguous: both command and URL are set');
  let type = server.type;
  if (type === undefined) type = hasCommand ? 'stdio' : hasUrl ? 'http' : undefined;
  if (type === 'streamable-http') type = 'http';
  if (type !== 'stdio' && type !== 'http') refuse('transport', 'Unsupported transport');

  const lines = ['[mcp_servers.' + name + ']'];
  if (server.enabled !== undefined) {
    if (typeof server.enabled !== 'boolean') refuse('shape', 'enabled must be a boolean');
    lines.push('enabled = ' + server.enabled);
  }
  if (server.enabledTools !== undefined) lines.push('enabled_tools = ' + array(stringArray(server.enabledTools, 'enabledTools')));
  if (server.disabledTools !== undefined) lines.push('disabled_tools = ' + array(stringArray(server.disabledTools, 'disabledTools')));

  if (type === 'stdio') {
    if (hasUrl || server.headers !== undefined || server.envHeaders !== undefined || server.bearerTokenEnvVar !== undefined) {
      refuse('shape', 'stdio transport contains HTTP-only fields');
    }
    lines.push('command = ' + quoted(stringValue(server.command, 'command')));
    if (server.args !== undefined) lines.push('args = ' + array(argumentList(server.args)));
    if (server.env !== undefined) {
      const values = record(server.env, 'env');
      for (const [key, value] of Object.entries(values)) {
        envName(key, 'env key');
        stringValue(value, 'env value');
      }
      lines.push('env = ' + inlineTable(values));
    }
    return lines.join('\n');
  }

  if (hasCommand || server.args !== undefined || server.env !== undefined) {
    refuse('shape', 'HTTP transport contains stdio-only fields');
  }
  const urlText = stringValue(server.url, 'url');
  let url;
  try { url = new URL(urlText); } catch { refuse('url', 'URL must be valid HTTP or HTTPS'); }
  if (!['http:', 'https:'].includes(url.protocol)) refuse('url', 'URL must be valid HTTP or HTTPS');
  if (url.username || url.password) refuse('url', 'URL credentials are unsafe');
  lines.push('url = ' + quoted(urlText));

  let bearer = server.bearerTokenEnvVar === undefined ? undefined :
    envName(server.bearerTokenEnvVar, 'bearerTokenEnvVar');
  const literalHeaders = {};
  const environmentHeaders = {};
  const seenHeaders = new Set();
  if (server.envHeaders !== undefined) {
    for (const [header, variable] of Object.entries(record(server.envHeaders, 'envHeaders'))) {
      if (!HEADER_NAME.test(header)) refuse('header', 'Invalid HTTP header name');
      const canonicalHeader = header.toLowerCase();
      if (seenHeaders.has(canonicalHeader)) refuse('header', 'Ambiguous duplicate header source');
      if (canonicalHeader === 'authorization' && bearer) refuse('header', 'Ambiguous duplicate bearer token source');
      seenHeaders.add(canonicalHeader);
      environmentHeaders[header] = envName(variable, 'envHeaders value');
    }
  }
  if (server.headers !== undefined) {
    for (const [header, value] of Object.entries(record(server.headers, 'headers'))) {
      if (!HEADER_NAME.test(header)) refuse('header', 'Invalid HTTP header name');
      stringValue(value, 'header value');
      const canonicalHeader = header.toLowerCase();
      if (seenHeaders.has(canonicalHeader)) refuse('header', 'Ambiguous duplicate header source');
      seenHeaders.add(canonicalHeader);
      const authorization = canonicalHeader === 'authorization';
      const environmentMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
      const bearerMatch = /^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
      if (authorization) {
        if (!bearerMatch) refuse('token', 'Literal Authorization secrets are not allowed');
        if (bearer) refuse('header', 'Ambiguous duplicate bearer token source');
        bearer = bearerMatch[1];
      } else if (environmentMatch) {
        environmentHeaders[header] = environmentMatch[1];
      } else {
        literalHeaders[header] = value;
      }
    }
  }
  if (bearer) lines.push('bearer_token_env_var = ' + quoted(bearer));
  if (Object.keys(literalHeaders).length) lines.push('http_headers = ' + inlineTable(literalHeaders));
  if (Object.keys(environmentHeaders).length) lines.push('env_http_headers = ' + inlineTable(environmentHeaders));
  return lines.join('\n');
}

const SKILL_LIBRARY = 'skill-library';

/** True for the http entry the hub injects for its skill-library server. */
function isHubSkillLibrary(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (typeof entry.url !== 'string' || entry.command !== undefined) return false;
  return entry.type === undefined || entry.type === 'http' || entry.type === 'streamable-http';
}

const warn = message => console.error('[codex-mcp] ' + message);

/** The user's servers as TOML. `report` collects what was left out (common/mcp-entries.js). */
function convertMcp(agentHubJson, reservedServers = [], env = process.env, nodeBin = process.execPath, report = []) {
  const reserved = new Set(reservedServers);
  const servers = Object.fromEntries(Object.entries(serversOf(agentHubJson, warn)).filter(([name]) => !reserved.has(name)));
  // The hub's skill-library server is replaced by the local stdio proxy, which adds the
  // path and out_dir arguments and forwards everything else to that same url. Keyed off
  // the injected entry, so it follows the hub's own switch for the feature.
  const useSkillProxy = env.AGENTHUB_SKILLS_MCP_ENABLED === '1';
  const blocks = Object.values(convertEach(servers, (name, entry) =>
    useSkillProxy && name === SKILL_LIBRARY && isHubSkillLibrary(entry)
      ? skillProxyToml(env, nodeBin)
      : convertServer(name, entry), report));
  return blocks.join('\n\n') + (blocks.length ? '\n' : '');
}

/** Codex needs an absolute interpreter and an explicit list of variables to forward. */
function skillProxyToml(env = process.env, nodeBin = process.execPath) {
  const runtime = env.RUNTIME || '/opt/session-agent';
  return [
    '[mcp_servers.' + SKILL_LIBRARY + ']',
    'command = ' + quoted(nodeBin),
    'args = ' + array([runtime + '/skills/server.mjs']),
    'env_vars = ' + array(['PATH', 'RUNTIME', 'TMPDIR', 'AGENTHUB_CALLBACK_URL', 'AGENTHUB_CALLBACK_TOKEN'])
  ].join('\n');
}

// Codex starts MCP subprocesses with a cleared environment and forwards only the
// variables named in env_vars, so the interpreter must be an absolute path and
// PATH/RUNTIME must be forwarded explicitly or the server dies before initialize.
const BUILTIN_SERVERS = [
  { name: 'agenthub_browser', dir: 'browser', flag: 'AGENTHUB_BROWSER_ENABLED', extraEnv: ['AGENTHUB_MODE', 'AGENTHUB_RUN_UID', 'AGENTHUB_POD_UID'] },
  // AGENTHUB_CONTAINERS_ENABLED decides whether the server registers the container tools
  // (docs/session-containers.md); with the cleared environment they would never appear in Codex.
  // decision_request, decision_wait and secret_request wait up to 30 minutes for a person. Codex
  // ends any MCP call after 60 seconds unless the server sets tool_timeout_sec, and the agent then
  // saw a timeout error instead of the answer the person gave a minute later.
  { name: 'agenthub_sessions', dir: 'sessions', flag: 'AGENTHUB_SPAWN_MCP_ENABLED', extraEnv: ['AGENTHUB_SESSION_ID', 'AGENTHUB_SECRET_ENV', 'AGENTHUB_CONTAINERS_ENABLED'], toolTimeoutSec: 1860 },
  { name: 'agenthub_files', dir: 'files', flag: 'AGENTHUB_FILES_MCP_ENABLED', extraEnv: ['AGENTHUB_WORKDIR', 'AGENTHUB_FILE_ROOT'] },
  { name: 'agenthub_network', dir: 'network', flag: 'AGENTHUB_NETWORK_MCP_ENABLED', extraEnv: [] }
];

function builtinToml(env = process.env, nodeBin = process.execPath) {
  const runtime = env.RUNTIME || '/opt/session-agent';
  const blocks = BUILTIN_SERVERS
    .filter(server => env[server.flag] === '1')
    .map(server => [
      '[mcp_servers.' + server.name + ']',
      'command = ' + quoted(nodeBin),
      'args = ' + array([runtime + '/' + server.dir + '/server.mjs']),
      'env_vars = ' + array([
        'PATH', 'RUNTIME', 'AGENTHUB_CALLBACK_URL', 'AGENTHUB_CALLBACK_TOKEN',
        ...server.extraEnv
      ]),
      ...(server.toolTimeoutSec ? ['tool_timeout_sec = ' + server.toolTimeoutSec] : [])
    ].join('\n'));
  return blocks.join('\n\n') + (blocks.length ? '\n' : '');
}

if (require.main === module) {
  if (process.argv[2] === '--builtin') {
    process.stdout.write(builtinToml());
  } else {
    try {
      const report = [];
      process.stdout.write(convertMcp(fs.readFileSync(process.argv[2], 'utf8'), process.argv.slice(3), process.env, process.execPath, report));
      saveReport(report, 'codex-mcp');
    } catch (error) {
      console.error('[codex-mcp] MCP configuration rejected: ' + error.message);
      process.exit(1);
    }
  }
}

module.exports = { convertMcp, builtinToml, skillProxyToml };
