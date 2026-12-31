'use strict';
// Reads the model lists of the pinned CLIs with the runtime's own probe, in empty homes with a
// synthetic key, and writes them as the fixture the newer-model tests use. See README.md.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const runtime = path.resolve(__dirname, '../../agent-runtime');
const { createModelCatalog } = require(runtime + '/common/model-catalog.js');
const file = path.resolve(__dirname, '../../frontend/src/lib/fixtures/cli-model-lists.json');

async function read(agent) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-lists-'));
  try {
    fs.mkdirSync(path.join(home, '.codex'));
    const env = {
      PATH: process.env.PATH, HOME: home, CODEX_HOME: path.join(home, '.codex'), AGENTHUB_AUTH_MODE: 'apikey',
      // Nothing listens there, so a CLI that asked its service would fail instead of reaching it.
      ANTHROPIC_API_KEY: 'synthetic', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
      DISABLE_AUTOUPDATER: '1', OPENCODE_DISABLE_AUTOUPDATE: '1'
    };
    const list = await createModelCatalog({ driver: require(`${runtime}/${agent}/driver.js`), env, home, cwd: home }).get();
    if (list.state !== 'ok') throw new Error(`${agent}: ${list.error?.message || list.state}`);
    const version = fs.readFileSync(`${runtime}/${agent}/Dockerfile`, 'utf8').match(/^ARG (?:CLAUDE_CODE|CODEX|OPENCODE)_VERSION=(.+)$/m)[1];
    if (list.cliVersion && list.cliVersion !== version) throw new Error(`${agent} ${list.cliVersion} is not the pinned ${version}`);
    return { version, models: list.models.map(({ id, label, resolvedId, isDefault }) => ({ id, label, resolvedId, isDefault })) };
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

(async () => {
  const lists = {};
  // One at a time: each CLI takes several hundred megabytes.
  for (const agent of ['claude', 'codex', 'opencode']) lists[agent] = await read(agent);
  fs.writeFileSync(file, JSON.stringify(lists, null, 1) + '\n');
  for (const [agent, { version, models }] of Object.entries(lists)) console.log(agent, version, models.length, 'models');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
