import fs from 'node:fs';
import builtins from '../common/builtin-servers.js';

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
}

// OpenCode has already replaced {env:NAME} in the configuration it hands over; the file still has it.
function resolve(value, env) {
  return JSON.parse(JSON.stringify(value), (key, item) =>
    typeof item === 'string' ? item.replace(/\{env:([^}]+)\}/g, (match, name) => env[name] ?? '') : item);
}
