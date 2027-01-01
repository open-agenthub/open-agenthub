'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createCommonServer } = require('../../agent-runtime/common/server');
const { FakeTerminal } = require('../../agent-runtime/session-agent/test/common-server-harness');

const first = process.argv[2] === 'first';
const missing = process.argv.includes('--missing');
let lost = false;
const home = first ? process.argv[3] : fs.mkdtempSync(join(tmpdir(), 'first-turn-'));
const hub = 'http://127.0.0.1:18581';
const url = hub + '/api/sessions/s1/start-files';
const starts = [];
const ready = Promise.withResolvers();
const env = { HOME: home, AGENTHUB_WORKDIR: home, AGENTHUB_FILE_ROOT: join(home, 'files'),
  AGENTHUB_PORT: '18582', AGENTHUB_MODE: 'interactive', AGENTHUB_HAS_REPO: '1',
  AGENTHUB_SESSION_ID: 's1', AGENTHUB_CALLBACK_TOKEN: 'proof-token', AGENTHUB_MODEL_LAUNCH: 'launch',
  AGENTHUB_CALLBACK_URL: hub + '/internal/sessions/s1', AGENTHUB_PROMPT: 'Explain', AGENTHUB_WAIT_FOR_FILES: '1' };

async function run() {
  if (!first) {
    const child = require('node:child_process').spawnSync(process.execPath, [__filename, 'first', home],
      { stdio: 'inherit', timeout: 10000 });
    assert.equal(child.status, 42);
    assert.equal((await fetch(hub + '/__replace', { method: 'POST' })).status, 204);
    env.AGENTHUB_MODEL_LAUNCH = 'replacement';
    env.AGENTHUB_RESUME = '1';
  }
  createCommonServer({ env, driver: {
    name: 'Proof', stateDir: '.proof', authFilename: 'proof.json', attachmentCapabilities: { localImagePaths: true, nativeImages: false, mcpImages: true },
    prepare() {}, isMissingResume: () => false, isResumeCommand: () => false,
    buildCommand: e => ({ cmd: 'proof', args: [e.AGENTHUB_PROMPT] })
  }, dependencies: {
    async fetch(input, options) {
      const response = await fetch(input, options);
      // Lose the first runtime after the hub has committed, before the launch callback returns.
      if (first && String(input).endsWith('/start-files') && options.method === 'POST' && response.status === 204)
        process.exit(42);
      if (missing && !lost && String(input).endsWith('/start-files') && options.method === 'POST' && response.status === 204) {
        lost = true;
        const state = await (await fetch(url)).json();
        assert.equal(state.released, 'replacement');
        const removed = await fetch(hub + '/api/sessions/s1/files/' + state.files[0].id, { method: 'DELETE' });
        assert.equal(removed.status, 204);
        return new Response(null, { status: 503 });
      }
      return response;
    },
    http: { createServer(handle) {
      const server = http.createServer(handle);
      const listen = server.listen.bind(server);
      server.listen = port => listen(port, '127.0.0.1', ready.resolve);
      return server;
    } },
    WebSocketServer: class { on() {} },
    pty: { spawn(cmd, [prompt]) {
      starts.push({ prompt, contents: [...prompt.matchAll(/local path "([^"]+)"/g)].map(m => fs.readFileSync(m[1], 'utf8')) });
      return new FakeTerminal();
    } }
  } });
  await ready.promise;
  const put = async (slot, body) => {
    const response = await fetch(url + '/' + slot, { method: 'PUT', body });
    assert.equal(response.status, 200, await response.text());
  };
  if (first) {
    await put(0, 'alpha');
    await new Promise(resolve => setTimeout(resolve, 2300));
    assert.equal(starts.length, 0);
    await put(1, 'beta');
  }
  if (missing) {
    for (let i = 0; i < 100; i++) {
      const state = await (await fetch(url)).json();
      if (state.readFailed) {
        assert.ok(!state.released);
        assert.equal(starts.length, 0);
        const decision = await fetch(url + '/without-missing', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision: state.revision })
        });
        assert.equal(decision.status, 200);
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  for (let i = 0; i < 80 && !starts.length; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(first, false);
  assert.equal(starts.length, 1);
  if (missing) {
    assert.ok(lost);
    assert.deepEqual(starts[0].contents, ['beta']);
    assert.match(starts[0].prompt, /Files missing at start.*notes\.txt/);
    console.log('PASS: lost acknowledgement, deleted file, explicit choice and remaining file');
    return;
  }
  assert.deepEqual(starts[0].contents, ['alpha', 'beta']);
  assert.match(starts[0].prompt, /notes\.txt[\s\S]*next\.txt[\s\S]*Explain$/);
  console.log('PASS: both files readable on replacement at the first launch, no early launch');
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  fs.rmSync(home, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
});
