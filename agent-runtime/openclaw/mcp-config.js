'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { convertEach, refuse, saveReport, serversOf } = require('../common/mcp-entries');

/**
 * Writes the session's MCP servers into OpenClaw's own config — `mcp.servers` in
 * `~/.openclaw/openclaw.json`. OpenClaw was the one runtime with no MCP wiring at all: its
 * entrypoint configured nothing and its driver passes no config flag, so a session's MCP servers
 * simply did not exist for it.
 *
 * Verified against the pinned CLI (2026.7.1-2) with `openclaw mcp list` / `openclaw mcp probe` and
 * `openclaw config validate`.
 */

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const SERVER_FIELDS = new Set([
  'type', 'command', 'args', 'env', 'url', 'headers', 'envHeaders',
  'bearerTokenEnvVar', 'enabled', 'enabledTools', 'disabledTools'
]);

/**
 * Marks the entries this module owns, so they can be withdrawn on the next start.
 *
 * Per server, not at the root: an unknown root key makes OpenClaw reject the whole file
 * ("<root>: Invalid input" from `openclaw config validate`), while an unknown key inside a server
 * entry validates cleanly. Bookkeeping is needed at all because `~/.openclaw` is the state
 * directory and is restored from the session's own tar, so the file comes back holding whatever the
 * previous incarnation wrote — and anything the agent added itself with `openclaw mcp add` has to
 * survive.
 */
const MANAGED_FLAG = 'agenthubManaged';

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

  // Enabled unless the caller disabled it. Stated rather than left out: the default is not ours to
  // rely on, and `openclaw mcp add --disabled` shows the field is what decides.
  const out = { enabled: server.enabled === undefined ? true : server.enabled };
  if (typeof out.enabled !== 'boolean') refuse('shape', 'enabled must be a boolean');
  // OpenClaw filters tools with toolFilter.include / .exclude, not with the flat lists the
  // AgentHub document uses.
  const filter = {};
  if (server.enabledTools !== undefined) filter.include = stringArray(server.enabledTools, 'enabledTools');
  if (server.disabledTools !== undefined) filter.exclude = stringArray(server.disabledTools, 'disabledTools');
  if (Object.keys(filter).length) out.toolFilter = filter;

  if (type === 'stdio') {
    if (hasUrl || server.headers !== undefined || server.envHeaders !== undefined ||
        server.bearerTokenEnvVar !== undefined) {
      refuse('shape', 'stdio transport contains HTTP-only fields');
    }
    // No explicit transport: a command is what makes an entry stdio, confirmed by a server
    // configured with command/args alone being listed and spawned.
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
  out.transport = 'streamable-http';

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

/** Converts an AgentHub MCP document to OpenClaw server entries, dropping runtime-owned names. */
const warn = message => console.error('[openclaw-mcp] ' + message);

/** The user's servers as OpenClaw entries. `report` collects what was left out (common/mcp-entries.js). */
function convertMcp(agentHubJson, reservedServers = [], env = process.env, nodeBin = process.execPath, report = []) {
  const reserved = new Set(reservedServers);
  const servers = Object.fromEntries(Object.entries(serversOf(agentHubJson, warn)).filter(([name]) => !reserved.has(name)));
  const runtime = env.RUNTIME || '/opt/session-agent';
  return convertEach(servers, (name, entry) => isSkillProxy(name, entry, runtime)
    ? localServer(entry.args[0], ['TMPDIR', 'HOME'], env, nodeBin)
    : convertServer(name, entry), report);
}

// The same builtins the Claude, Codex and OpenCode images register. Each entry still checks its
// module exists before it is rendered, because a custom image may leave one out.
//
// extraEnv lists what a server reads beyond the callback pair, and has to be complete: OpenClaw
// starts an MCP child with a cleared environment, so a variable not named here is simply unset in
// the server. For agenthub_sessions that would have been AGENTHUB_SESSION_ID (every peer message
// is addressed from it) and AGENTHUB_CONTAINERS_ENABLED (without it the container tools vanish).
const BUILTIN_SERVERS = [
  { name: 'agenthub_browser', dir: 'browser', flag: 'AGENTHUB_BROWSER_ENABLED', extraEnv: ['AGENTHUB_MODE', 'AGENTHUB_RUN_UID', 'AGENTHUB_POD_UID'] },
  { name: 'agenthub_sessions', dir: 'sessions', flag: 'AGENTHUB_SPAWN_MCP_ENABLED',
    extraEnv: ['AGENTHUB_SESSION_ID', 'AGENTHUB_SECRET_ENV', 'AGENTHUB_CONTAINERS_ENABLED', 'AGENTHUB_SECRETS_DIR', 'HOME'] },
  { name: 'agenthub_files', dir: 'files', flag: 'AGENTHUB_FILES_MCP_ENABLED', extraEnv: ['AGENTHUB_WORKDIR', 'AGENTHUB_FILE_ROOT'] },
  { name: 'agenthub_network', dir: 'network', flag: 'AGENTHUB_NETWORK_MCP_ENABLED', extraEnv: [] }
];

const SKILL_LIBRARY = 'skill-library';

/**
 * The runtime-owned servers, as OpenClaw entries.
 *
 * OpenClaw spawns an MCP server with a cleared environment — a probe child saw two variables and
 * neither RUNTIME nor AGENTHUB_CALLBACK_TOKEN — so every variable the server needs has to be stated
 * here. They are written as `${NAME}` references, not values: OpenClaw interpolates those from its
 * own environment (verified: a `${AGENTHUB_CALLBACK_TOKEN}` reference reached the child as the real
 * token, a literal passed through unchanged). That matters because `~/.openclaw` is archived into
 * the session's state tar and uploaded, so a literal token here would be a credential leaving the
 * pod.
 */
function builtinServers(env = process.env, nodeBin = process.execPath) {
  const runtime = env.RUNTIME || '/opt/session-agent';
  const servers = {};
  for (const server of BUILTIN_SERVERS) {
    if (env[server.flag] !== '1') continue;
    const module = `${runtime}/${server.dir}/server.mjs`;
    // Guarded the same way the shared entrypoint guards its own builtins: a custom image may not
    // ship one, and a server pointing at a missing file fails on every turn instead of once.
    if (!fs.existsSync(module)) continue;
    servers[server.name] = localServer(module, server.extraEnv, env, nodeBin);
  }
  return servers;
}

function localServer(module, extraEnv, env, nodeBin) {
  // Only variables that are actually set. OpenClaw resolves each reference when it loads the
  // config and reports an unset one as `Missing env var "X" - feature using this value will be
  // unavailable`, which turns an optional variable such as AGENTHUB_FILE_ROOT into a warning on
  // every command for no reason.
  const names = ['PATH', 'RUNTIME', 'AGENTHUB_CALLBACK_URL', 'AGENTHUB_CALLBACK_TOKEN', ...extraEnv]
    .filter(name => env[name] !== undefined && env[name] !== '');
  return {
    enabled: true,
    command: nodeBin,
    args: [module],
    env: Object.fromEntries(names.map(name => [name, '${' + name + '}']))
  };
}

/**
 * The skill-library entry as the shared entrypoint leaves it: the local proxy, `node
 * <runtime>/skills/server.mjs`, with no environment. That is enough for the runtimes that pass
 * their own environment on, but OpenClaw clears it, so the proxy started without a callback url
 * or token and every library call failed. The entry is rebuilt like a builtin instead of being
 * converted as a user server.
 */
function isSkillProxy(name, entry, runtime) {
  return name === SKILL_LIBRARY && entry && typeof entry === 'object' && !Array.isArray(entry) &&
    entry.url === undefined && Array.isArray(entry.args) && entry.args.length === 1 &&
    entry.args[0] === `${runtime}/skills/server.mjs`;
}

/**
 * Merges servers into an existing OpenClaw config, withdrawing the ones a previous start wrote and
 * leaving everything else — including servers the agent added itself — alone.
 */
function mergeServers(config, servers) {
  const base = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const mcp = base.mcp && typeof base.mcp === 'object' && !Array.isArray(base.mcp) ? base.mcp : {};
  const existing = mcp.servers && typeof mcp.servers === 'object' && !Array.isArray(mcp.servers)
    ? mcp.servers : {};

  const kept = Object.fromEntries(Object.entries(existing)
    .filter(([, entry]) => !(entry && typeof entry === 'object' && entry[MANAGED_FLAG] === true)));
  const managed = Object.fromEntries(Object.entries(servers)
    .map(([name, entry]) => [name, { ...entry, [MANAGED_FLAG]: true }]));
  const merged = { ...kept, ...managed };

  const nextMcp = { ...mcp };
  if (Object.keys(merged).length === 0) delete nextMcp.servers;
  else nextMcp.servers = merged;

  const out = { ...base };
  if (Object.keys(nextMcp).length === 0) delete out.mcp;
  else out.mcp = nextMcp;
  return out;
}

/**
 * Moves the literal env and header values of the user's servers out of the config file.
 *
 * `~/.openclaw` is the state directory, archived into the session's state tar and uploaded, so a
 * value written into openclaw.json was persisted in object storage although the next start
 * regenerates it from the session's MCP document anyway (#446). Excluding the file instead would
 * also drop what has to survive a resume: the agent's own settings and the servers it added with
 * `openclaw mcp add`. So each literal becomes a `${AGENTHUB_MCP_VALUE_<n>}` reference — OpenClaw
 * interpolates those from its environment, as it does for the callback token — and the values go
 * to `envFile`, outside the state directory, for the entrypoint to export.
 *
 * A value that already contains a reference is left as it is: it holds no secret of its own, and
 * a reference moved into the environment would no longer be interpolated.
 */
function externalizeValues(servers) {
  const values = {};
  let next = 1;
  const reference = value => {
    if (value.includes('${')) return value;
    const name = `AGENTHUB_MCP_VALUE_${next++}`;
    values[name] = value;
    return '${' + name + '}';
  };
  const out = {};
  for (const name of Object.keys(servers).sort()) {
    const server = { ...servers[name] };
    for (const field of ['env', 'headers']) {
      if (!server[field]) continue;
      server[field] = Object.fromEntries(Object.entries(server[field])
        .map(([key, value]) => [key, reference(value)]));
    }
    out[name] = server;
  }
  return { servers: out, values };
}

function shellQuote(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function writeEnvFile(envFile, values) {
  const lines = Object.entries(values).map(([name, value]) => `${name}=${shellQuote(value)}\n`);
  fs.mkdirSync(path.dirname(envFile), { recursive: true });
  fs.writeFileSync(envFile, lines.join(''), { mode: 0o600 });
  // writeFileSync applies the mode only when it creates the file.
  fs.chmodSync(envFile, 0o600);
}

function readJson(file) {
  if (!file || !fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

/**
 * Rewrites `mcp.servers` from the session's effective MCP document plus the enabled builtins.
 *
 * A server that cannot be used is left out and reported, like in the other runtimes. A document that
 * is no MCP configuration at all is still fatal.
 */
function writeConfig(configPath, userMcpPath, reservedServers = [], env = process.env,
  envFile = env.AGENTHUB_OPENCLAW_MCP_ENV_FILE) {
  const report = [];
  const converted = userMcpPath && fs.existsSync(userMcpPath)
    ? convertMcp(fs.readFileSync(userMcpPath, 'utf8'), reservedServers, env, process.execPath, report)
    : {};
  saveReport(report, 'openclaw-mcp', env);
  const { servers: userServers, values } = externalizeValues(converted);
  if (envFile) writeEnvFile(envFile, values);
  else if (Object.keys(values).length) throw new Error('MCP values need an env file outside the state directory');
  const merged = mergeServers(readJson(configPath), { ...userServers, ...builtinServers(env) });
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  return configPath;
}

if (require.main === module) {
  try {
    writeConfig(process.argv[2], process.argv[3] || '', process.argv.slice(4));
  } catch (error) {
    console.error('[openclaw-mcp] MCP configuration rejected: ' + error.message);
    process.exit(1);
  }
}

module.exports = {
  convertMcp, builtinServers, mergeServers, writeConfig, externalizeValues, MANAGED_FLAG, BUILTIN_SERVERS
};
