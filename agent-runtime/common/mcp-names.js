'use strict';

const fs = require('node:fs');
const { DIRS } = require('./builtin-servers');
const { onlyServers, plain, saveReport } = require('./mcp-entries');

/**
 * One rule for the names of a session's MCP servers, applied once before any agent's converter runs
 * (docs/mcp-server-names.md).
 *
 * Every CLI takes a name like "docs.example", and each one writes it in its own way into the tool's name.
 * So the agents get a name that none of them has to change, and the hub goes on hearing the configured
 * one: a rule or a block for "docs.example" must hold whatever the server is called in the session.
 */
const OUTPUT = '/tmp/agenthub-mcp-names.json';

// No "__" and no "_" at either end: in "mcp__server__tool" the first "__" after the server then always
// ends its name. With "a..b" as "a__b", its tool "ping" and the tool "b__ping" of a server "a" would be
// one and the same to every rule.
const SAFE = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/;
// Cut where a server name still leaves room for the tool: Codex shortens what is longer than 128 characters.
const joined = (name, others) => name.replace(others, '_').replace(/^_/, '').slice(0, 64).replace(/_$/, '') || 'server';
/** A name that is safe as the agent writes it: Codex turns "a--b" into "a__b". */
function sessionName(name, spell) {
  const wanted = joined(name, /[^A-Za-z0-9-]+/g);
  return SAFE.test(spell(wanted)) ? wanted : joined(name, /[^A-Za-z0-9]+/g);
}

/** How the agents that do not take every safe name as it is write a server into a tool's name. */
const SPELLING = {
  claude: name => name.replace(/[^A-Za-z0-9_-]/g, '_'),
  codex: name => name.replaceAll('-', '_')
};
const same = name => name;

/**
 * The servers under the names the agent gets. `names` has the configured name of every one that is called
 * something else, and `report` one line for each that could not even keep its translated name.
 *
 * Claude Code translates by itself, shows the configured name in its lists, and its hooks have always
 * reported the translated one, which is what existing rules say. So there a name stays, and is not in
 * `names`, as long as Claude's translation is ours and no other server has it.
 */
function plan(servers, agent = '') {
  const spell = agent === 'codex' ? SPELLING.codex : same;
  const taken = new Map(Object.keys(DIRS).map(name => [spell(name), name]));
  const out = [];
  const names = [];
  const report = [];
  // The names that need no change come first: they are the ones existing rules and habits know.
  const rank = name => !SAFE.test(name) || !SAFE.test(spell(name)) ? 2 : spell(name) === name ? 0 : 1;
  for (const name of Object.keys(servers).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1))) {
    // A built-in name is left to the merge that comes after this.
    if (Object.hasOwn(DIRS, name)) { out.push([name, servers[name]]); continue; }
    const wanted = sessionName(name, spell);
    let given = wanted;
    // "-" and not "_": OpenCode joins server and tool with "_", and "docs_2_ping" could be "2_ping" of "docs".
    for (let number = 2; taken.has(spell(given)); number++) given = `${wanted}-${number}`;
    const other = taken.get(spell(wanted));
    taken.set(spell(given), name);
    const kept = given === name || agent === 'claude' && given === wanted && SPELLING.claude(name) === given;
    if (!kept) names.push([given, name]);
    if (given !== wanted) report.push({ name: plain(name, 64) || '?', reason: 'renamed', as: plain(given, 64), other: plain(other, 64) });
    out.push([kept ? name : given, servers[name]]);
  }
  return { servers: Object.fromEntries(out), names: Object.fromEntries(names), report };
}

function configuredNames(env = process.env) {
  try {
    const names = JSON.parse(env.AGENTHUB_MCP_NAMES || '{}');
    return names && typeof names === 'object' && !Array.isArray(names)
      ? Object.entries(names).filter(([, name]) => typeof name === 'string') : [];
  } catch { return []; }
}

/** The name the hub knows a tool by. `agent` names the spelling of the tool's name, if it has one. */
function configuredTool(tool, env = process.env, agent = '') {
  const [, server, rest] = /^mcp__(.+?)__(.*)$/s.exec(tool) || [];
  const name = server && configuredNames(env).find(([given]) => (SPELLING[agent] || same)(given) === server)?.[1];
  return name ? `mcp__${name}__${rest}` : tool;
}

/** The same for the server that an MCP resource tool names in an argument. */
function configuredServer(server, env = process.env) {
  return configuredNames(env).find(([given]) => given === server)?.[1] ?? server;
}

/**
 * Server and tool of a rule, "mcp__server__tool" or "server:tool", with the server as the agent writes it.
 * The server is looked up among those of the session, longest first, because a configured name may itself
 * hold "__" or end with "_". Null for a server the session does not have, and false when the rule's name is
 * one we gave to another server: the agent would apply it to that one.
 */
function ruleParts(rule, env = process.env) {
  const names = configuredNames(env);
  const known = names.map(([given, name]) => [name, given]);
  try {
    const { mcpServers } = JSON.parse(fs.readFileSync(env.AGENTHUB_MCP_CONFIG, 'utf8'));
    for (const name of Object.keys(mcpServers))
      if (!names.some(([given]) => given === name)) known.push([name, SPELLING.claude(name)]);
  } catch { /* No servers, or none that can be read. */ }
  for (const [name, given] of known.sort(([a], [b]) => b.length - a.length))
    for (const prefix of [`mcp__${name}__`, `${name}:`])
      if (rule.startsWith(prefix) && rule.length > prefix.length) return { server: given, tool: rule.slice(prefix.length) };
  return names.some(([given]) => rule.startsWith(`mcp__${given}__`) || rule.startsWith(`${given}:`)) ? false : null;
}

/** Writes the document for the agent if something in it changes, and prints the names for AGENTHUB_MCP_NAMES. */
function main(input, { agent = '', output = OUTPUT, env = process.env } = {}) {
  let document;
  try { document = JSON.parse(fs.readFileSync(input, 'utf8')); } catch { return {}; }
  // Not a configuration: the converters say what is wrong with it.
  if (!document || typeof document !== 'object' || Array.isArray(document)) return {};
  const given = document.mcpServers;
  if (given !== undefined && (!given || typeof given !== 'object' || Array.isArray(given))) return {};
  const report = [];
  const clean = onlyServers(document, report);
  const servers = clean.mcpServers ?? {};
  const planned = plan(servers, agent);
  report.push(...planned.report);
  if (report.length) saveReport(report, 'mcp-config', env);
  if (clean !== document || Object.keys(planned.servers).some(name => !Object.hasOwn(servers, name)))
    fs.writeFileSync(output, JSON.stringify({ mcpServers: planned.servers }), { mode: 0o600, flag: 'wx' });
  return planned.names;
}

if (require.main === module)
  process.stdout.write(JSON.stringify(main(process.argv[2], { agent: process.argv[3] })));

module.exports = { OUTPUT, SPELLING, configuredNames, configuredServer, configuredTool, main, plan, ruleParts };
