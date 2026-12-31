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

  const out = {};
  if (type === 'http') out.type = 'http';
  if (server.enabled !== undefined) {
    if (typeof server.enabled !== 'boolean') refuse('shape', 'enabled must be a boolean');
    out.enabled = server.enabled;
  }
  if (server.enabledTools !== undefined) out.enabledTools = stringArray(server.enabledTools, 'enabledTools');
  if (server.disabledTools !== undefined) out.disabledTools = stringArray(server.disabledTools, 'disabledTools');

  if (type === 'stdio') {
    if (hasUrl || server.headers !== undefined || server.envHeaders !== undefined ||
        server.bearerTokenEnvVar !== undefined) {
      refuse('shape', 'stdio transport contains HTTP-only fields');
    }
    out.command = stringValue(server.command, 'command');
    if (server.args !== undefined) out.args = argumentList(server.args);
    if (server.env !== undefined) {
      const values = record(server.env, 'env');
      const env = {};
      for (const [key, value] of Object.entries(values)) {
        envName(key, 'env key');
        env[key] = stringValue(value, 'env value');
      }
      out.env = env;
    }
    return out;
  }

  if (hasCommand || server.args !== undefined || server.env !== undefined) {
    refuse('shape', 'HTTP transport contains stdio-only fields');
  }
  const urlText = stringValue(server.url, 'url');
  let url;
  try { url = new URL(urlText); } catch { refuse('url', 'URL must be valid HTTP or HTTPS'); }
  if (!['http:', 'https:'].includes(url.protocol)) refuse('url', 'URL must be valid HTTP or HTTPS');
  if (url.username || url.password) refuse('url', 'URL credentials are unsafe');
  out.url = urlText;

  const headers = {};
  const seenHeaders = new Set();
  let bearer = server.bearerTokenEnvVar === undefined ? undefined :
    envName(server.bearerTokenEnvVar, 'bearerTokenEnvVar');

  if (server.envHeaders !== undefined) {
    for (const [header, variable] of Object.entries(record(server.envHeaders, 'envHeaders'))) {
      if (!HEADER_NAME.test(header)) refuse('header', 'Invalid HTTP header name');
      const canonicalHeader = header.toLowerCase();
      if (seenHeaders.has(canonicalHeader)) refuse('header', 'Ambiguous duplicate header source');
      if (canonicalHeader === 'authorization' && bearer) refuse('header', 'Ambiguous duplicate bearer token source');
      seenHeaders.add(canonicalHeader);
      if (canonicalHeader === 'authorization') {
        bearer = envName(variable, 'envHeaders value');
      } else {
        headers[header] = '${' + envName(variable, 'envHeaders value') + '}';
      }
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
        headers[header] = 'Bearer ${' + bearer + '}';
      } else if (environmentMatch) {
        headers[header] = '${' + environmentMatch[1] + '}';
      } else {
        headers[header] = value;
      }
    }
  }
  if (bearer && !Object.keys(headers).some(h => h.toLowerCase() === 'authorization')) {
    headers.Authorization = 'Bearer ${' + bearer + '}';
  }
  if (Object.keys(headers).length) out.headers = headers;
  return out;
}

const warn = message => console.error('[cursor-mcp] ' + message);

/** The user's servers as Cursor's mcp.json. `report` collects what was left out (common/mcp-entries.js). */
function convertMcp(agentHubJson, reservedServers = [], report = []) {
  const reserved = new Set(reservedServers);
  const servers = Object.fromEntries(Object.entries(serversOf(agentHubJson, warn)).filter(([name]) => !reserved.has(name)));
  return JSON.stringify({ mcpServers: convertEach(servers, convertServer, report) }, null, 2) + '\n';
}

if (require.main === module) {
  try {
    const report = [];
    process.stdout.write(convertMcp(fs.readFileSync(process.argv[2], 'utf8'), process.argv.slice(3), report));
    saveReport(report, 'cursor-mcp');
  } catch (error) {
    console.error('[cursor-mcp] MCP configuration rejected: ' + error.message);
    process.exit(1);
  }
}

module.exports = { convertMcp };
