import fs from 'node:fs';

const file = process.argv[2];
const config = JSON.parse(fs.readFileSync(file, 'utf8'));
const env = process.env;

// Cursor filters the environment of stdio servers. Only a server added by the
// runtime gets references, and the CLI resolves them when it starts the server.
function add(name, merge, extra = []) {
  const entry = merge(config, env.RUNTIME).mcpServers[name];
  if (!entry || entry === config.mcpServers[name]) return;
  const names = ['AGENTHUB_CALLBACK_URL', 'AGENTHUB_CALLBACK_TOKEN', ...extra];
  entry.env = Object.fromEntries(names.filter(key => env[key]).map(key => [key, '${env:' + key + '}']));
  config.mcpServers[name] = entry;
}

// Without the mode the server tells a routine's agent that somebody watches the browser. Without the run and
// pod the hub refuses a routine the browser (BrowserRequestAuthorizer).
if (env.AGENTHUB_BROWSER_ENABLED === '1')
  add('agenthub_browser', (await import('../browser/configure-claude.mjs')).mergeClaudeMcp,
    ['AGENTHUB_MODE', 'AGENTHUB_RUN_UID', 'AGENTHUB_POD_UID']);
if (env.AGENTHUB_SPAWN_MCP_ENABLED === '1')
  add('agenthub_sessions', (await import('../sessions/configure.mjs')).mergeSessionsMcp,
    ['AGENTHUB_SESSION_ID', 'AGENTHUB_SECRET_ENV', 'AGENTHUB_CONTAINERS_ENABLED', 'AGENTHUB_SECRETS_DIR', 'HOME']);
if (env.AGENTHUB_NETWORK_MCP_ENABLED === '1')
  add('agenthub_network', (await import('../network/configure.mjs')).mergeNetworkMcp);
if (env.AGENTHUB_FILES_MCP_ENABLED === '1')
  add('agenthub_files', (await import('../files/configure.mjs')).mergeFilesMcp,
    ['RUNTIME', 'AGENTHUB_WORKDIR', 'AGENTHUB_FILE_ROOT']);
if (env.AGENTHUB_SKILLS_MCP_ENABLED === '1')
  add('skill-library', (await import('../skills/configure.mjs')).mergeSkillsMcp);

fs.writeFileSync(file, JSON.stringify(config) + '\n', { mode: 0o600 });
