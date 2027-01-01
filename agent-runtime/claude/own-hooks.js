'use strict';

// AgentHub's hooks answer whether a tool may run. They start with an empty environment and take the values of the pod,
// so that a project's settings do not change them, like the built-in MCP servers (common/builtin-servers.js,
// docs/claude-hooks.md).

const fs = require('node:fs');
const path = require('node:path');
const { builtinEnvironment } = require('../common/builtin-servers');

const ENV_FILE = '/tmp/agenthub-hook-env.json';
// A model or provider key is not in it: no hook needs one.
const environment = env => ({ ...builtinEnvironment(env), ...Object.fromEntries(Object.entries(env).filter(([name]) =>
  name === 'CURL_CA_BUNDLE' || name.startsWith('AGENTHUB_') && !/API_KEY/.test(name))) });

function writeEnvironment(env = process.env, file = ENV_FILE) {
  // Removed first and created exclusively: a link left at this name is not written through.
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify(environment(env)), { mode: 0o600, flag: 'wx' });
}

/** The same settings, each command started through own-hook.mjs. `args` makes the CLI start it without a shell. */
function useLauncher(settings, env = process.env, nodeBin = process.execPath) {
  const launcher = path.posix.join(env.RUNTIME || '/opt/session-agent', 'claude', 'own-hook.mjs');
  const through = (event, hook) => ({ ...hook, command: '/usr/bin/env',
    // A custom image can need the library path to start Node at all.
    args: ['-i', ...(env.LD_LIBRARY_PATH ? ['LD_LIBRARY_PATH=' + env.LD_LIBRARY_PATH] : []), nodeBin, launcher, event, hook.command] });
  return { ...settings, hooks: Object.fromEntries(Object.entries(settings.hooks).map(([event, groups]) =>
    [event, groups.map(group => ({ ...group, hooks: group.hooks.map(hook => through(event, hook)) }))])) };
}

if (require.main === module) {
  writeEnvironment();
  const file = process.argv[2];
  fs.writeFileSync(file, JSON.stringify(useLauncher(JSON.parse(fs.readFileSync(file, 'utf8'))), null, 2) + '\n', { mode: 0o600 });
}

module.exports = { ENV_FILE, environment, useLauncher, writeEnvironment };
