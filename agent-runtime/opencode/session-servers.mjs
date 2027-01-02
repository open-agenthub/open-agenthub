import fs from 'node:fs';
import builtins from '../common/builtin-servers.js';
import { JOINED_BUILTINS, cleanName } from './policy-gate.mjs';

/**
 * Puts the session's own MCP entries back, whole, and removes a built-in name the session does not have.
 * OpenCode combines the `mcp` blocks of the user's and the project's configuration key by key, so a managed
 * block could not remove a field that only the project sets. It calls this hook with the combined configuration, before it starts a server.
 */
export function restoreSessionServers(config, env = process.env, fsImpl = fs) {
  let own = {};
  // Unreadable is as good as empty: a built-in name then has no server instead of another one.
  try { own = JSON.parse(fsImpl.readFileSync(env.AGENTHUB_OPENCODE_CONFIG, 'utf8')).mcp || {}; } catch {}
  config.mcp ??= {};
  for (const name of Object.keys(builtins.DIRS)) delete config.mcp[name];
  for (const [name, entry] of Object.entries(own)) config.mcp[name] = resolve(entry, env);
  return dropClashing(config.mcp, Object.keys(own));
}

/**
 * Removes the servers that are not the session's own and whose tools could get the name of one of its tools;
 * OpenCode keeps only one of two tools with the same name. It writes `<server>_<tool>` and replaces other characters with
 * "_", so "a.b" clashes with "a_b", and "a" with "a_b" because of a tool "b_…". Returns their names.
 */
function dropClashing(mcp, own) {
  const kept = [...own, ...Object.keys(builtins.DIRS)];
  const dropped = Object.keys(mcp).filter(name => {
    if (own.includes(name)) return false;
    const clean = cleanName(name);
    return kept.some(other => other === clean || other.startsWith(clean + '_') || clean.startsWith(other + '_'))
      || JOINED_BUILTINS.some(tool => tool.startsWith(clean + '_'));
  });
  for (const name of dropped) delete mcp[name];
  return dropped;
}

// OpenCode has already replaced {env:NAME} in the configuration it hands over; the file still has it.
function resolve(value, env) {
  return JSON.parse(JSON.stringify(value), (key, item) =>
    typeof item === 'string' ? item.replace(/\{env:([^}]+)\}/g, (match, name) => env[name] ?? '') : item);
}
