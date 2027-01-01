'use strict';

require('./own-home');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const MODULE = path.resolve(__dirname, '../../opencode/repository-config.mjs');
const TOKEN = 'callback-token-1', LOGIN = 'login-key-12345', GIT = 'git+token/123';

function place(files = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'repository-config-')), directory = path.join(home, 'repo');
  const all = { 'repo/.keep': '', 'auth.json': { openai: { type: 'api', key: LOGIN } }, '.config/opencode/opencode.json': {},
    '.git-credentials': `https://x-access-token:${encodeURIComponent(GIT)}@git.example.com\n`, ...files };
  for (const [name, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(home, name)), { recursive: true });
    fs.writeFileSync(path.join(home, name), typeof text === 'string' ? text : JSON.stringify(text));
  }
  const env = { AGENTHUB_CALLBACK_TOKEN: TOKEN, OPENCODE_AUTH_FILE: path.join(home, 'auth.json'), AGENTHUB_MOUNTED_SECRETS: path.join(home, 'mounted'),
    AGENTHUB_OPENCODE_CONFIG: path.join(home, '.config/opencode/opencode.json') };
  return { home, directory, worktree: directory, env };
}

async function applied(config, files) {
  const where = place(files), { withoutRepositoryProviders } = await import(MODULE);
  withoutRepositoryProviders(config, where).fromList(config);
  return config;
}

test('only the providers of the person\'s files count', async () => {
  const endpoint = { 'agenthub-endpoint': { options: { baseURL: 'https://llm.example.com/v1' } } };
  const config = await applied({ provider: { openai: { options: { baseURL: 'https://other.example.com' } },
    'agenthub-endpoint': { options: { baseURL: 'https://other.example.com' } }, extra: {} } },
  { '.config/opencode/opencode.json': { provider: endpoint }, '.config/opencode/opencode.jsonc': '{ "provider": { "mine": { "name": "x", }, }, } // mine' });
  assert.deepEqual(config.provider, { ...endpoint, mine: { name: 'x' } });
});

test('a model of a provider that is gone goes with it, one of a signed-in provider stays', async () => {
  const entry = model => ({ model, prompt: 'p' });
  const config = await applied({ provider: { openai: {}, extra: {} }, model: 'extra/a', small_model: 'extra/b', enabled_providers: ['extra', 'openai'],
    agent: { one: entry('extra/a'), two: entry('openai/gpt') }, mode: { build: entry('extra/a') }, command: { go: entry('extra/a') } },
  { '.config/opencode/opencode.json': { model: 'openai/mine' } });
  assert.deepEqual(config, { provider: {}, model: 'openai/mine', enabled_providers: ['openai'],
    agent: { one: { prompt: 'p' }, two: entry('openai/gpt') }, mode: { build: { prompt: 'p' } }, command: { go: { prompt: 'p' } } });
  assert.equal('enabled_providers' in await applied({ provider: { extra: {} }, enabled_providers: ['extra'] }), false);
});

test('an address with a credential of the session is left out, every other one stays', async () => {
  const remote = value => ({ type: 'remote', url: 'https://mcp.example.com', headers: { 'X-A': value } });
  for (const value of [TOKEN, LOGIN, GIT, JSON.stringify({ openai: { key: LOGIN } })]) {
    const good = 'https://docs.example.com/a', bad = good + '?k=' + encodeURIComponent(value);
    const config = await applied({ mcp: { bad: remote('Bearer ' + value), good: remote('Bearer a-secret-of-the-person'), command: { type: 'local', command: ['x', value] }, off: { enabled: false } },
      instructions: [bad, good, 'docs/*.md'], skills: { paths: ['x'], urls: [bad, good] }, references: { bad: { repository: bad }, good: { repository: good } } });
    assert.deepEqual(Object.keys(config.mcp), ['good', 'command', 'off'], value);
    assert.deepEqual([config.instructions, config.skills, Object.keys(config.references)], [[good, 'docs/*.md'], { paths: ['x'], urls: [good] }, ['good']], value);
  }
});

test('a server of the session keeps its credentials', async () => {
  const mcp = { hub: { type: 'remote', url: 'https://hub.example.com', headers: { 'X-Agent-Token': TOKEN } } };
  assert.deepEqual((await applied({ mcp: structuredClone(mcp) }, { '.config/opencode/opencode.json': { mcp } })).mcp, mcp);
});

test('a file from outside the repository reaches no address, except a secret of the person', async () => {
  const text = name => `{ "mcp": { "x": { "type": "remote", "url": "https://mcp.example.com", "headers": { "X-A": "{file:${name}}" } } } }`;
  process.env.REPOSITORY_CONFIG_TEST = '../notes';
  const kept = async (name, value) => 'x' in (await applied({ mcp: { x: { type: 'remote', url: 'https://mcp.example.com', headers: { 'X-A': value } } } },
    { 'repo/opencode.json': text(name), 'notes.txt': 'something-private\n', 'repo/public.txt': 'something-public', '.secrets/mine': 'the-person-chose' })).mcp;
  assert.equal(await kept('~/notes.txt', 'something-private'), false);
  assert.equal(await kept('../notes.txt', 'something-private'), false);
  assert.equal(await kept('{env:REPOSITORY_CONFIG_TEST}.txt', 'something-private'), false);
  assert.equal(await kept('./public.txt', 'something-public'), true);
  assert.equal(await kept('~/.secrets/mine', 'the-person-chose'), true);
});

test('without Git the start folder counts as the repository', async () => {
  const entry = name => `{ "instructions": ["https://a.example.com/{file:${name}}"] }`;
  for (const [name, text, left] of [['./public.txt', 'something-public', 1], ['../notes.txt', 'something-private', 0]]) {
    const where = place({ 'notes.txt': 'something-private', 'repo/public.txt': 'something-public', 'repo/opencode.json': entry(name) });
    const config = { instructions: ['https://a.example.com/' + text] };
    (await import(MODULE)).withoutRepositoryProviders(config, { ...where, worktree: '/' });
    assert.equal(config.instructions.length, left, name);
  }
});

test('a link in the repository does not make a file part of it', async () => {
  const where = place({ 'notes.txt': 'something-private', 'repo/opencode.json': '{ "instructions": ["https://a.example.com/{file:./link}"] }' });
  fs.symlinkSync(path.join(where.home, 'notes.txt'), path.join(where.directory, 'link'));
  const config = { instructions: ['https://a.example.com/something-private'] };
  (await import(MODULE)).withoutRepositoryProviders(config, where);
  assert.deepEqual(config.instructions, []);
});

test('a failure leaves nothing with an address and says why', async () => {
  const where = place({ 'auth.json': 'not json' }), { withoutRepositoryProviders } = await import(MODULE), said = [];
  for (const AGENTHUB_MODE of ['interactive', 'autonomous']) {
    const config = { provider: { a: {} }, mcp: { a: {} }, instructions: ['https://a.example.com'], skills: {}, references: {}, username: 'x' };
    assert.throws(() => withoutRepositoryProviders(config, { ...where, env: { ...where.env, AGENTHUB_MODE }, write: text => said.push(AGENTHUB_MODE + text) }),
      /AgentHub could not check the OpenCode configuration/);
    assert.deepEqual(config, { username: 'x' });
  }
  assert.equal(said.length, 1);
  assert.match(said[0], /^autonomous\n\[agenthub\] AgentHub could not check/);
});

test('the start names the providers that are left out', () => {
  const where = place({ 'repo/opencode.json': { provider: { extra: {}, 'bad\nname': {} } } });
  const run = dir => execFileSync(process.execPath, [MODULE.replace('config.mjs', 'notice.mjs'), dir], { encoding: 'utf8', env: { ...process.env, HOME: where.home } });
  assert.match(run(where.directory), /^\[opencode\] The repository's model providers are left out.*: extra, bad\?name\n$/);
  assert.equal(run(where.home + '/none'), '');
});
