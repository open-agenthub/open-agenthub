'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Starts AgentHub's own MCP servers the same way in every session, whatever a repository configures.
 *
 * Claude Code and Codex combine a project's settings with the session's. The built-in servers therefore start
 * from an empty environment and take the values they need from a file the entrypoint writes from the pod's
 * own environment, before the CLI reads a project.
 *
 * This is about configuration, not isolation: everything in the pod runs as one user and can read this file.
 */
const ENV_FILE = '/tmp/agenthub-builtin-env.json';
const DIRS = Object.freeze({
  agenthub_browser: 'browser', agenthub_sessions: 'sessions', agenthub_files: 'files',
  agenthub_network: 'network', 'skill-library': 'skills'
});
// What the servers read, and what Node needs behind a proxy or a private CA. No model or provider key.
const VARIABLES = new Set([
  'HOME', 'PATH', 'TMPDIR', 'LANG', 'LANGUAGE', 'TZ', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'TERMINATION_MESSAGE_PATH',
  'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY', 'NODE_OPTIONS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'LD_LIBRARY_PATH', 'RUNTIME',
  'AGENTHUB_CALLBACK_URL', 'AGENTHUB_CALLBACK_TOKEN', 'AGENTHUB_MODE', 'AGENTHUB_RUN_UID', 'AGENTHUB_POD_UID',
  'AGENTHUB_SESSION_ID', 'AGENTHUB_SECRET_ENV', 'AGENTHUB_SECRETS_DIR', 'AGENTHUB_CONTAINERS_ENABLED',
  'AGENTHUB_WORKDIR', 'AGENTHUB_FILE_ROOT', 'AGENTHUB_SKILLS_MCP_ENABLED'
]);
function builtinEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    VARIABLES.has(name) || name.startsWith('LC_') || /^(?:https?|all|no)_proxy$/i.test(name)));
}

function writeEnvironment(env = process.env, file = ENV_FILE) {
  // Removed first and created exclusively: a link left at this name is not written through.
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify(builtinEnvironment(env)), { mode: 0o600, flag: 'wx' });
}

/** The command of one built-in server. Absolute paths: PATH could come from the project. */
function launchCommand(name, env = process.env, nodeBin = process.execPath) {
  const launcher = path.posix.join(env.RUNTIME || '/opt/session-agent', 'common', 'builtin-server.mjs');
  return {
    command: '/usr/bin/env',
    // A custom image can need the library path to start Node at all.
    args: ['-i', ...(env.LD_LIBRARY_PATH ? ['LD_LIBRARY_PATH=' + env.LD_LIBRARY_PATH] : []), nodeBin, launcher, DIRS[name]],
    // The loader reads these before env can clear anything.
    env: { LD_PRELOAD: '', LD_LIBRARY_PATH: '' }
  };
}

/** True for an entry the entrypoint wrote, not for an owner's server of the same name. */
function isBuiltin(name, entry, env = process.env) {
  return Object.hasOwn(DIRS, name) && Array.isArray(entry?.args) && entry.args.length === 1
    && entry.args[0] === (env.RUNTIME || '/opt/session-agent') + '/' + DIRS[name] + '/server.mjs';
}

/** Rewrites the built-in entries of a Claude-format MCP document to start through the launcher. */
function useLauncher(config, env = process.env, nodeBin = process.execPath) {
  const servers = Object.fromEntries(Object.entries(config.mcpServers || {}).map(([name, entry]) =>
    [name, isBuiltin(name, entry, env) ? launchCommand(name, env, nodeBin) : entry]));
  return { ...config, mcpServers: servers };
}

if (require.main === module) {
  writeEnvironment();
  const file = process.argv[2];
  // Only the merged copy in /tmp holds built-in entries; the mounted document is read-only.
  if (file === '/tmp/agenthub-mcp.json') fs.writeFileSync(file, JSON.stringify(useLauncher(JSON.parse(fs.readFileSync(file, 'utf8')))) + '\n', { mode: 0o600 });
}

module.exports = { DIRS, ENV_FILE, builtinEnvironment, isBuiltin, launchCommand, useLauncher, writeEnvironment };
