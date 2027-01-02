'use strict';

const fs = require('node:fs');
const { convertEach, refuse, saveReport, serversOf } = require('../common/mcp-entries');
const { launchCommand } = require('../common/builtin-servers');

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

// JSON's escapes are valid in TOML, but JSON leaves DEL as it is and TOML does not allow it.
function quoted(value) { return JSON.stringify(value).replaceAll('\u007f', '\\u007f'); }
function array(values) { return '[' + values.map(quoted).join(', ') + ']'; }
function inlineTable(values) {
  return '{ ' + Object.keys(values).sort().map(key => quoted(key) + ' = ' + quoted(values[key])).join(', ') + ' }';
}

function convertServer(name, input) {
  if (!SERVER_NAME.test(name)) refuse('name', 'Invalid server name');
  const server = record(input, 'MCP server');
  const unknown = Object.keys(server).filter(key => !SERVER_FIELDS.has(key));
  if (unknown.length) refuse('fields', 'Unsupported MCP server field');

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

/** The user's servers as TOML. `report` collects what was left out (common/mcp-entries.js). */
function convertMcp(agentHubJson, reservedServers = [], env = process.env, nodeBin = process.execPath, report = []) {
  const reserved = new Set(reservedServers);
  const servers = Object.fromEntries(Object.entries(serversOf(agentHubJson)).filter(([name]) => !reserved.has(name)));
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

/**
 * A built-in server as a TOML table. Fields with a default are written too: Codex combines the tables of all
 * its configuration files key by key (docs/builtin-server-config.md).
 */
function launcherToml(name, env, nodeBin, toolTimeoutSec) {
  const { command, args, env: values } = launchCommand(name, env, nodeBin);
  return [
    '[mcp_servers.' + name + ']',
    'command = ' + quoted(command),
    'args = ' + array(args),
    'env = ' + inlineTable(values),
    'env_vars = []',
    'cwd = ' + quoted(workingDirectory(env)),
    'enabled = true',
    'disabled_tools = []',
    ...(toolTimeoutSec ? ['tool_timeout_sec = ' + toolTimeoutSec] : [])
  ].join('\n');
}

function workingDirectory(env) {
  return fs.existsSync(env.AGENTHUB_WORKDIR || '') ? env.AGENTHUB_WORKDIR : '/workspace';
}

function skillProxyToml(env = process.env, nodeBin = process.execPath) {
  return launcherToml(SKILL_LIBRARY, env, nodeBin);
}

const BUILTIN_SERVERS = [
  { name: 'agenthub_browser', flag: 'AGENTHUB_BROWSER_ENABLED', toolTimeoutSec: 1860 },
  // decision_request, decision_wait and secret_request wait up to 30 minutes for a person. Codex
  // ends any MCP call after 60 seconds unless the server sets tool_timeout_sec, and the agent then
  // saw a timeout error instead of the answer the person gave a minute later.
  { name: 'agenthub_sessions', flag: 'AGENTHUB_SPAWN_MCP_ENABLED', toolTimeoutSec: 1860 },
  { name: 'agenthub_files', flag: 'AGENTHUB_FILES_MCP_ENABLED' },
  { name: 'agenthub_network', flag: 'AGENTHUB_NETWORK_MCP_ENABLED' }
];

function builtinToml(env = process.env, nodeBin = process.execPath) {
  const blocks = BUILTIN_SERVERS
    .filter(server => env[server.flag] === '1')
    .map(server => launcherToml(server.name, env, nodeBin, server.toolTimeoutSec));
  return blocks.join('\n\n') + (blocks.length ? '\n' : '');
}

/**
 * Codex reads /etc/codex/managed_config.toml last, over the project's .codex/config.toml, and again after
 * /clear. That directory is read-only in a session and holds a link to this file (project-requirements.js).
 * A file and not `-c` options: those are visible in the process list and in the session's log.
 */
const MANAGED_FILE = '/tmp/agenthub-codex-managed.toml';

/**
 * Every server the session configures, and the built-in names it does not have switched off, so that an entry
 * of the project cannot take their place. `report` is the same as for config.toml and is not sent twice.
 */
function managedToml(agentHubJson, env = process.env, nodeBin = process.execPath) {
  const own = convertMcp(agentHubJson, BUILTIN_SERVERS.map(server => server.name), env, nodeBin)
    .split('\n\n').filter(Boolean).map(block => withDefaults(block.trim(), env));
  const blocks = [...own, builtinToml(env, nodeBin).trim()].filter(Boolean);
  // The first line of each table: a value can hold the same text.
  const present = new Set(blocks.join('\n\n').split('\n\n').map(block => block.split('\n', 1)[0]));
  for (const name of [...BUILTIN_SERVERS.map(server => server.name), SKILL_LIBRARY]) {
    if (!present.has('[mcp_servers.' + name + ']')) {
      blocks.push('[mcp_servers.' + name + ']\ncommand = "/usr/bin/false"\nargs = []\nenabled = false');
    }
  }
  return blocks.join('\n\n') + '\n';
}

/** Writes out the defaults of an owner's server: an absent field would be taken from the project. */
function withDefaults(block, env) {
  const defaults = {
    enabled: 'true', disabled_tools: '[]',
    ...(/^command = /m.test(block) ? { args: '[]', env: '{}', env_vars: '[]', cwd: quoted(workingDirectory(env)) } : {})
  };
  return [block, ...Object.entries(defaults)
    .filter(([key]) => !new RegExp('^' + key + ' = ', 'm').test(block)).map(([key, value]) => key + ' = ' + value)].join('\n');
}

function readDocument(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return '{}'; }
}

if (require.main === module) {
  if (process.argv[2] === '--builtin') {
    process.stdout.write(builtinToml());
  } else if (process.argv[2] === '--managed') {
    // The same document as for config.toml: under another name a server would be there twice, once unprotected.
    const toml = managedToml(process.argv[3] ? readDocument(process.argv[3]) : '{}');
    fs.rmSync(MANAGED_FILE, { force: true });
    fs.writeFileSync(MANAGED_FILE, toml, { mode: 0o600, flag: 'wx' });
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

module.exports = { MANAGED_FILE, convertMcp, builtinToml, managedToml, skillProxyToml };
