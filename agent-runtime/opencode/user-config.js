'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { convertEach, refuse, saveReport } = require('../common/mcp-entries');

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const GO_PROVIDER = 'opencode-go';
// The provider id a custom endpoint (docs/custom-model-endpoints.md) is registered under. Its own
// id rather than "openai": that one is OpenCode's built-in provider, and a block under its name
// would be merged into the built-in model catalogue instead of replacing it.
const ENDPOINT_PROVIDER = 'agenthub-endpoint';

// Coding-capable OpenCode Go models, best first. An ordered list rather than one pinned id: the Go
// catalogue changes every few weeks, and a renamed model should degrade to the next one here
// instead of leaving the session on a model that no longer exists. Cost matters too — Go limits
// usage by dollar value per window, so the first choice is a strong coder that does not spend the
// window in an afternoon.
const GO_MODEL_PREFERENCE = Object.freeze([
  'glm-5.3', 'kimi-k2.7-code', 'deepseek-v4-pro', 'kimi-k3', 'qwen3.8-max', 'minimax-m3'
]);

function warn(message) {
  process.stderr.write('[opencode-config] ' + message + '\n');
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Claude-style "${VAR}" becomes OpenCode's "{env:VAR}", so a secret the hub passes by reference
// stays a reference instead of being resolved into a file under $HOME.
function placeholders(value) {
  return value.replace(PLACEHOLDER, (_, name) => '{env:' + name + '}');
}

function stringMap(value, keyPattern, label, keyReason) {
  if (value === undefined) return undefined;
  if (!record(value)) refuse('shape', label + ' must be an object');
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (keyPattern && !keyPattern.test(key)) refuse(keyReason, label + ' has an invalid key');
    if (typeof item !== 'string') refuse('shape', label + ' values must be strings');
    out[key] = placeholders(item);
  }
  return out;
}

/** Converts one server of the hub's Claude-format MCP config into OpenCode's `mcp` shape. */
function convertServer(server) {
  if (!record(server)) refuse('shape', 'server must be an object');
  const hasCommand = server.command !== undefined;
  const hasUrl = server.url !== undefined;
  if (hasCommand && hasUrl) refuse('both', 'both command and url are set');
  let type = server.type;
  if (type === undefined) type = hasCommand ? 'stdio' : hasUrl ? 'http' : undefined;

  const out = {};
  if (type === 'stdio') {
    if (typeof server.command !== 'string' || !server.command) refuse('shape', 'command must be a string');
    const args = server.args === undefined ? [] : server.args;
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) refuse('shape', 'args must be strings');
    out.type = 'local';
    out.command = [server.command, ...args];
    const environment = stringMap(server.env, ENV_NAME, 'env', 'variable');
    if (environment) out.environment = environment;
  } else if (type === 'http' || type === 'streamable-http' || type === 'sse') {
    let url;
    try { url = new URL(server.url); } catch { refuse('url', 'url must be valid'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') refuse('url', 'url must be http or https');
    out.type = 'remote';
    out.url = server.url;
    const headers = stringMap(server.headers, null, 'headers', 'header');
    if (headers) out.headers = headers;
  } else {
    refuse('transport', 'unsupported transport');
  }
  out.enabled = server.enabled !== false;
  return out;
}

/**
 * Every server of the effective MCP config, in OpenCode's shape. A server that cannot be converted
 * is left out rather than failing the start: one bad entry in a shared catalogue should cost that
 * server, not the whole session. `report` collects those (common/mcp-entries.js).
 */
function convertMcp(servers, report = []) {
  return record(servers) ? convertEach(servers, (name, server) => {
    if (!SERVER_NAME.test(name)) refuse('name', 'invalid server name');
    return convertServer(server);
  }, report) : {};
}

/** What was left out, before the session's instructions are written: they tell the agent. Not on every
 * writing of the configuration, which also happens after a login or an account switch. */
function reportMcp(env = process.env) {
  const report = [];
  const config = readJson(env.AGENTHUB_MCP_CONFIG);
  convertMcp(record(config) ? config.mcpServers : undefined, report);
  if (report.length) saveReport(report, 'opencode-mcp', env);
}

function readJson(file) {
  if (!file) return undefined;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}

/** The provider whose models the default should come from, or null to leave OpenCode's choice. */
function goProviderFor(env, auth) {
  if (env.AGENTHUB_AUTH_MODE === 'apikey') return env.OPENCODE_API_KEY ? GO_PROVIDER : null;
  // A subscription login may be for any provider OpenCode supports. Only an OpenCode Go login
  // gets a Go default; anything else is left to OpenCode, which picks among what is logged in.
  return record(auth) && record(auth[GO_PROVIDER]) ? GO_PROVIDER : null;
}

/** Picks the first preferred model the catalogue offers, else the first non-free one listed. */
function selectGoModel(catalogText) {
  const offered = String(catalogText || '').split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.startsWith(GO_PROVIDER + '/'))
    .map(line => line.slice(GO_PROVIDER.length + 1));
  if (offered.length === 0) return null;
  const preferred = GO_MODEL_PREFERENCE.find(model => offered.includes(model));
  const fallback = offered.find(model => !model.endsWith('-free')) || offered[0];
  return GO_PROVIDER + '/' + (preferred || fallback);
}

function listGoModels(env) {
  return execFileSync('opencode', ['models', GO_PROVIDER], {
    env, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore']
  });
}

function defaultModel(env, auth, list = listGoModels) {
  // The model chosen at create (#461) wins over the operator's image-wide override.
  const override = (env.AGENTHUB_MODEL_NAME || env.AGENTHUB_OPENCODE_MODEL || '').trim();
  if (override) return override;
  if (!goProviderFor(env, auth)) return null;
  try {
    return selectGoModel(list(env));
  } catch {
    warn('could not list the OpenCode Go models; leaving the default model to OpenCode.');
    return null;
  }
}

/**
 * The provider block for a custom endpoint. @ai-sdk/openai-compatible ships inside the pinned CLI
 * (verified on 1.18.35: nothing is downloaded), and speaks /chat/completions under baseURL. The key
 * stays a reference, so it is resolved from the agent child's environment and never written under
 * $HOME, where the archive and the agent could read it.
 */
function endpointProvider(env) {
  const { settings, FIRST_TOKEN_TIMEOUT_MS } = require('../common/model-endpoint');
  const { url, model, key } = settings(env);
  // headerTimeout defaults to 5 minutes on 1.18.35, shorter than a first turn takes on a
  // self-hosted server (FIRST_TOKEN_TIMEOUT_MS).
  const options = { baseURL: url, headerTimeout: FIRST_TOKEN_TIMEOUT_MS };
  if (key) options.apiKey = '{env:AGENTHUB_MODEL_API_KEY}';
  return {
    provider: {
      [ENDPOINT_PROVIDER]: {
        npm: '@ai-sdk/openai-compatible', name: 'Custom endpoint', options,
        models: { [model]: { name: model } }
      }
    },
    model: ENDPOINT_PROVIDER + '/' + model
  };
}

function userConfig(env, deps = {}) {
  const mcpConfig = readJson(env.AGENTHUB_MCP_CONFIG);
  const auth = readJson(env.OPENCODE_AUTH_FILE);
  const config = { $schema: 'https://opencode.ai/config.json' };
  if (env.AGENTHUB_AUTH_MODE === 'customendpoint') {
    // The endpoint's model wins over AGENTHUB_OPENCODE_MODEL and the Go default: no other
    // provider is logged in, so any other model would fail the first request.
    const endpoint = endpointProvider(env);
    config.provider = endpoint.provider;
    config.model = endpoint.model;
  } else {
    const model = defaultModel(env, auth, deps.listModels);
    if (model) config.model = model;
  }
  const instructions = env.AGENTHUB_OPENCODE_INSTRUCTIONS;
  if (instructions && fs.existsSync(instructions)) config.instructions = [instructions];
  const mcp = convertMcp(record(mcpConfig) ? mcpConfig.mcpServers : undefined);
  if (Object.keys(mcp).length) config.mcp = mcp;
  return config;
}

function writeUserConfig(outputPath, env = process.env, deps = {}) {
  const config = userConfig(env, deps);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  return config;
}

if (require.main === module && process.argv[2] === '--mcp-report') reportMcp();
else if (require.main === module) {
  const config = writeUserConfig(process.argv[2]);
  console.log('[opencode] model: ' + (config.model || 'OpenCode default') +
    ', MCP servers: ' + Object.keys(config.mcp || {}).length);
}

module.exports = {
  ENDPOINT_PROVIDER, GO_MODEL_PREFERENCE, convertMcp, convertServer, defaultModel, endpointProvider, goProviderFor,
  reportMcp, selectGoModel, userConfig, writeUserConfig
};
