'use strict';

require('./own-home');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const load = () => import('../../opencode/provider-list.mjs');

function folders(files) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-list-')), worktree = path.join(home, 'repo'), directory = path.join(worktree, 'app');
  fs.mkdirSync(directory, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(home, name)), { recursive: true });
    fs.writeFileSync(path.join(home, name), typeof text === 'string' ? text : JSON.stringify({ enabled_providers: text }));
  }
  return { home, worktree, directory };
}

async function restored(files, where = {}) {
  const config = { enabled_providers: [], model: 'a/b' };
  (await load()).restoreProviderList(config, { ...folders(files), ...where });
  return config;
}

test('without a list of their own every provider is available again', async () => {
  assert.deepEqual(await restored({}), { model: 'a/b' });
  assert.deepEqual(await restored({ 'repo/opencode.json': '{ "model": "x/y" } not even json' }), { model: 'a/b' });
});

test('a list of the person or the repository stays, the last file wins', async () => {
  const order = ['.config/opencode/config.json', '.config/opencode/opencode.json', '.config/opencode/opencode.jsonc', 'repo/opencode.json',
    'repo/opencode.jsonc', 'repo/app/opencode.json', 'repo/app/.opencode/opencode.json', 'repo/.opencode/opencode.json', '.opencode/opencode.json'];
  const files = {};
  for (const [index, name] of order.entries()) {
    files[name] = ['p' + index];
    assert.deepEqual((await restored(files)).enabled_providers, ['p' + index], name);
  }
});

test('a folder above the repository does not count, and an empty list stays empty', async () => {
  assert.equal((await restored({ 'opencode.json': ['outside'] })).enabled_providers, undefined);
  assert.deepEqual((await restored({ 'repo/opencode.json': [] })).enabled_providers, []);
});

test('comments and trailing commas are read, an address in a string is not a comment', async () => {
  const text = '// one\n{ "$schema": "https://example.com/a,}", /* two */ "enabled_providers": ["a", "b",], }';
  assert.deepEqual((await restored({ 'repo/opencode.jsonc': text })).enabled_providers, ['a', 'b']);
});

test('a comment ends at any line break, and placeholders get their values', async () => {
  assert.deepEqual((await restored({ 'repo/opencode.json': '{"enabled_providers":["a"],\r// hi\r"share":"disabled"}' })).enabled_providers, ['a']);
  process.env.SAMPLE_PROVIDER = 'from-env';
  try {
    const text = '{\n// {file:missing}\n"enabled_providers": ["{env:SAMPLE_PROVIDER}", "{file:name.txt}", "{file:~/name.txt}"] }';
    assert.deepEqual((await restored({ 'repo/opencode.json': text, 'repo/name.txt': ' near\n', 'name.txt': 'home' })).enabled_providers, ['from-env', 'near', 'home']);
  } finally { delete process.env.SAMPLE_PROVIDER; }
  await assert.rejects(restored({ 'repo/opencode.json': '{"enabled_providers": ["{file:missing}"]}' }));
});

test('a file with a list that cannot be read leaves the session without a model', async () => {
  const { restoreProviderList } = await load(), config = { enabled_providers: [] };
  assert.throws(() => restoreProviderList(config, folders({ 'repo/opencode.json': '{ "enabled_providers": [ }' })));
  const denied = { readFileSync: () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); } };
  assert.throws(() => restoreProviderList(config, { ...folders({}), fsImpl: denied }));
  assert.deepEqual(config.enabled_providers, []);
});

test('the plugin opens the provider list last', async () => {
  const { AgentHubPolicy } = await import('../../opencode/policy-plugin.mjs');
  const hooks = await AgentHubPolicy({ client: {}, ...folders({ 'repo/opencode.json': ['a'] }) });
  const before = process.env.HOME; process.env.HOME = '/nonexistent';
  try {
    const config = { enabled_providers: [] };
    await hooks.config(config);
    assert.deepEqual(config.enabled_providers, ['a']);
    assert.deepEqual(config.permission, { '*': 'allow' });
    await assert.rejects(hooks.config({ enabled_providers: [], permission: { bash: 'never' } }));
    // A failure before it: nothing is opened.
    const broken = Object.defineProperty({ enabled_providers: [] }, 'mcp', { get() { throw new Error('sample'); } });
    await assert.rejects(hooks.config(broken));
    assert.deepEqual(broken.enabled_providers, []);
  } finally { process.env.HOME = before; }
});
