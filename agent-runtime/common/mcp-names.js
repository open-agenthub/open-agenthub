'use strict';

const fs = require('node:fs');
const { DIRS } = require('./builtin-servers');
const { plain, saveReport } = require('./mcp-entries');

/**
 * One rule for the names of a session's MCP servers, applied once before any agent's converter runs
 * (docs/mcp-server-names.md).
 *
 * Every CLI takes a name like "docs.example", and each one writes it in its own way into the tool's name.
 * So the agents get a name that none of them has to change, and the hub goes on hearing the configured
 * one: a rule or a block for "docs.example" must hold whatever the server is called in the session.
 */
const OUTPUT = '/tmp/agenthub-mcp-names.json';
const clean = name => name.replace(/[^A-Za-z0-9_-]/gu, '_');

/**
 * The servers under the names the agent gets. `names` has the configured name of every one that is called
 * something else, and `report` one line for each that could not even keep its translated name.
 * With `keep`, a name stays as long as no other server has the same translation, and is not in `names`:
 * Claude Code translates by itself, shows the configured name in its lists, and its hooks have always
 * reported the translated one, which is what existing rules say.
 */
function plan(servers, keep = false) {
  const taken = new Map(Object.keys(DIRS).map(name => [name, name]));
  const out = [];
  const names = [];
  const report = [];
  const configured = Object.keys(servers);
  // Names that need no translation first: they are the ones existing rules and habits know. A built-in
  // name is left to the merge that comes after this.
  const unchanged = configured.filter(name => clean(name) === name);
  for (const name of unchanged) { taken.set(name, name); out.push([name, servers[name]]); }
  for (const name of configured.filter(name => clean(name) !== name).sort()) {
    const wanted = clean(name);
    let given = wanted;
    for (let number = 2; taken.has(given); number++) given = `${wanted}_${number}`;
    taken.set(given, name);
    const kept = keep && given === wanted;
    if (!kept) names.push([given, name]);
    if (given !== wanted) report.push({ name: plain(name, 64) || '?', reason: 'renamed', as: plain(given, 64), other: plain(taken.get(wanted), 64) });
    out.push([kept ? name : given, servers[name]]);
  }
  return { servers: Object.fromEntries(out), names: Object.fromEntries(names), report };
}

function configuredNames(env = process.env) {
  try {
    const names = JSON.parse(env.AGENTHUB_MCP_NAMES || '{}');
    return names && typeof names === 'object' && !Array.isArray(names)
      ? Object.entries(names).filter(([, name]) => typeof name === 'string').sort(([a], [b]) => b.length - a.length) : [];
  } catch { return []; }
}

/** The name the hub knows a tool by. `spell` is how the agent writes the server into the tool's name. */
function configuredTool(tool, env = process.env, spell = name => name) {
  for (const [given, name] of configuredNames(env)) {
    const prefix = `mcp__${spell(given)}__`;
    if (tool.startsWith(prefix)) return `mcp__${name}__${tool.slice(prefix.length)}`;
  }
  return tool;
}

/** The same for the server that an MCP resource tool names in an argument. */
function configuredServer(server, env = process.env) {
  return configuredNames(env).find(([given]) => given === server)?.[1] ?? server;
}

/** What the agent writes for a server that a rule names as it is configured. A name this session does not
 * have stays as it is, so that its rule cannot reach another server. */
function givenServer(server, env = process.env) {
  const given = configuredNames(env).find(([, name]) => name === server)?.[0];
  if (given) return given;
  try {
    const { mcpServers } = JSON.parse(fs.readFileSync(env.AGENTHUB_MCP_CONFIG, 'utf8'));
    if (Object.hasOwn(mcpServers, server)) return clean(server);
  } catch { /* No servers, or none that can be read. */ }
  return server;
}

/** Writes the document for the agent if a name in it changes, and prints the names for AGENTHUB_MCP_NAMES. */
function main(input, { keep = false, output = OUTPUT, env = process.env } = {}) {
  let document;
  try { document = JSON.parse(fs.readFileSync(input, 'utf8')); } catch { return {}; }
  const servers = document?.mcpServers;
  // Not a configuration: the converters say what is wrong with it.
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return {};
  const planned = plan(servers, keep);
  if (planned.report.length) saveReport(planned.report, 'mcp-names', env);
  if (Object.keys(planned.servers).some(name => !Object.hasOwn(servers, name)))
    fs.writeFileSync(output, JSON.stringify({ ...document, mcpServers: planned.servers }), { mode: 0o600, flag: 'wx' });
  return planned.names;
}

if (require.main === module)
  process.stdout.write(JSON.stringify(main(process.argv[2], { keep: process.argv.includes('--keep') })));

module.exports = { OUTPUT, clean, configuredServer, configuredTool, givenServer, main, plan };
