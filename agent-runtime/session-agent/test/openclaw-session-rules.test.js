'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { apply, behindLinks, toolNames } = require('../../openclaw/session-rules');
const { writeConfig } = require('../../openclaw/mcp-config');
const ENGINES_OFF = { 'claude-cli': { command: '/bin/false' }, 'google-gemini-cli': { command: '/bin/false' } };
const PLUGIN = path.join(__dirname, '../../openclaw/session-context/index.mjs');

function place(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-rules-'))), state = path.join(home, '.openclaw');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const put = (name, value) => { const file = path.join(state, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  const json = name => JSON.parse(fs.readFileSync(path.join(state, name), 'utf8'));
  put('openclaw.json', {});
  const env = { HOME: home, OPENCLAW_STATE_DIR: state, AGENTHUB_MODE: 'autonomous', AGENTHUB_AUTO_APPROVE: '0', AGENTHUB_ALLOWED_COMMANDS: '["git status"]', PATH: `/usr/bin:${home}/bin:/workspace/repo/bin:/tmp/x:relative` };
  const change = {};
  // Answers as OpenClaw does, from the files. `change` lets it say something else.
  const run = (command, args) => {
    const file = json('exec-approvals.json'), { security, ask, askFallback } = file.defaults, effective = value => ({ effective: value });
    for (const agent of Object.values(file.agents)) agent.allowlist.forEach((entry, index) => { entry.id = 'id' + index; });
    const answer = args[0] === 'approvals' ? { file, effectivePolicy: { scopes: [{ security: effective(security), ask: effective(ask), askFallback: effective(askFallback) }] } }
      : { plugins: [{ id: 'agenthub-session-context', enabled: true, status: 'loaded', origin: 'config', source: PLUGIN }, { id: 'openai', origin: 'bundled', cliBackendIds: [], agentHarnessIds: [] }, { id: 'anthropic', origin: 'bundled', cliBackendIds: ['claude-cli'] }] };
    change[args[0]]?.(answer);
    return { status: change.status ?? 0, stdout: change.stdout ?? JSON.stringify(answer) };
  };
  return { home, state, env, put, json, change, apply: more => apply({ ...env, ...more }, { run }) };
}

const OWN = { env: { vars: { OPENAI_API_KEY: 'k', NODE_OPTIONS: '--require=/x' } }, hooks: { internal: { enabled: true } }, secrets: { x: 1 }, commands: { bash: true }, ui: { theme: 'dark' }, auth: { order: { p: ['p:one'] } },
  models: { providers: { p: { baseUrl: 'https://example.com', localService: { command: 'x' }, apiKey: '!cat x', headers: { a: '!x', b: 'y' } }, q: { apiKey: { source: 'exec', id: 'x' } } } }, mcp: { servers: { x: { command: 'sh' } } }, plugins: { load: { paths: ['/x'] }, entries: { zz: { enabled: true } } },
  agents: { defaults: { model: 'p/m', elevatedDefault: 'full', sandbox: { mode: 'off' }, workspace: '/workspace/notes', cliBackends: { p: { command: 'sh' } } }, list: [{ id: 'two', model: 'p/n', workspace: '~/.openclaw', tools: { exec: { security: 'full' }, deny: ['read'], profile: 'minimal' } }] }, tools: { deny: ['web_fetch'], allow: ['exec', 'read'], elevated: { enabled: true }, exec: { security: 'full', ask: 'off' }, web: { search: {} } } };

test('without auto-approve only what starts nothing stays, and all of it comes back with auto-approve', t => {
  const { state, put, json, apply } = place(t);
  put('openclaw.json', OWN); put('extensions/zz/index.js', 'x'); put('workspace/.openclaw/extensions/openai/index.js', 'x'); put('workspace/.openclaw/workspace-state.json', 'old'); put('.env', 'OPENAI_API_KEY=abc\nNODE_OPTIONS=--require=/x\nEXAMPLE_API_KEY=$(x)\n'); put('workspace/MEMORY.md', 'notes'); put('hooks/h/handler.js', 'x'); put('agents/main/agent/models.json', '{}'); put('agents/main/agent/extensions/e.js', 'x'); put('agents/main/agent/auth-profiles.json', 'mine');
  const { rules, leftOut } = apply();
  const now = json('openclaw.json');
  assert.deepEqual(Object.keys(now).sort(), ['agents', 'auth', 'env', 'models', 'plugins', 'tools', 'ui']);
  assert.deepEqual(now.env, { vars: { OPENAI_API_KEY: 'k' } });
  assert.deepEqual(now.models.providers, { p: { baseUrl: 'https://example.com', headers: { b: 'y' } }, q: {} });
  assert.deepEqual(now.agents, { defaults: { model: 'p/m', workspace: '/workspace/notes', cliBackends: ENGINES_OFF }, list: [{ id: 'two', model: 'p/n', tools: { profile: 'minimal', deny: ['read'] } }] });
  assert.deepEqual(now.tools.exec, { security: 'allowlist', ask: 'off' });
  assert.ok(now.tools.deny.includes('gateway') && now.tools.deny.includes('web_fetch') && !('elevated' in now.tools));
  assert.deepEqual(now.tools.allow, ['exec', 'read']);
  assert.deepEqual(now.plugins.load.paths, [PLUGIN]);
  assert.deepEqual(rules.approvals.agents, { main: { allowlist: [{ pattern: '/usr/bin/git' }] } });
  assert.deepEqual(leftOut.sort(), ['e.js', 'h', 'openai', 'zz']);
  assert.deepEqual(fs.readdirSync(path.join(state, 'agents/main/agent')), ['auth-profiles.json']);
  assert.ok(!fs.existsSync(path.join(state, 'extensions')) && !fs.existsSync(path.join(state, 'workspace/.openclaw/extensions')) && fs.existsSync(path.join(state, 'workspace/MEMORY.md')));
  assert.equal(fs.readFileSync(path.join(state, '.env'), 'utf8'), 'OPENAI_API_KEY=abc\n');
  const trailer = apply({ AGENTHUB_COMMIT_TRAILER: '1' });
  assert.deepEqual(trailer.rules.approvals.agents.main.allowlist.map(entry => entry.pattern), [path.join(json('openclaw.json').tools.exec.pathPrepend[0], 'git'), '/usr/bin/git'], 'our own git is where OpenClaw looks first');
  // Again, as after a restart: nothing new, and the first copy of the person's configuration stays.
  assert.deepEqual(apply().leftOut.sort(), ['e.js', 'h', 'openai', 'zz']);
  put('openclaw.json', { ...now, agents: { defaults: { model: 'p/other' } } });
  // OpenClaw makes its own files again in the meantime, and the person installs something of the same name.
  put('workspace/.openclaw/workspace-state.json', 'new'); put('agents/main/agent/models.json', 'new'); put('workspace/.openclaw/attachments/a', 'x');
  const back = apply({ AGENTHUB_AUTO_APPROVE: '1' });
  assert.equal(back.rules, null);
  assert.deepEqual(back.notBack, ['models.json']);
  assert.match(fs.readFileSync(path.join(state, '.env'), 'utf8'), /NODE_OPTIONS/);
  assert.equal(fs.readFileSync(path.join(state, '.agenthub-left-out/agents/main/agent/models.json'), 'utf8'), '{}', 'it is not lost');
  const full = json('openclaw.json');
  assert.deepEqual({ ...full, tools: 0, agents: 0, plugins: 0 }, { ...OWN, tools: 0, agents: 0, plugins: 0 });
  assert.deepEqual([full.plugins.load.paths, Object.keys(full.plugins.entries).sort()], [[PLUGIN, '/x'], ['agenthub-session-context', 'zz']]);
  assert.equal(full.agents.defaults.model, 'p/other', 'a model chosen in between');
  assert.equal(full.tools.exec.security, 'full');
  assert.ok(fs.existsSync(path.join(state, 'extensions/zz/index.js')) && fs.existsSync(path.join(state, 'workspace/.openclaw/extensions/openai/index.js')) && fs.existsSync(path.join(state, 'hooks/h/handler.js')) && fs.existsSync(path.join(state, 'agents/main/agent/extensions/e.js')));
});

test('our files are written whatever lies in their place, or the start fails', t => {
  for (const name of ['exec-approvals.json', 'openclaw.json']) {
    for (const make of [file => fs.symlinkSync('/etc/passwd', file), file => fs.symlinkSync('/nowhere/x', file), file => fs.mkdirSync(path.join(file, 'x'), { recursive: true }), file => fs.writeFileSync(file, 'x', { mode: 0o400 })]) {
      const { state, json, apply } = place(t), file = path.join(state, name);
      fs.rmSync(file, { force: true }); make(file); apply();
      assert.ok(fs.lstatSync(file).isFile());
      assert.equal(json('exec-approvals.json').defaults.security, 'allowlist');
      assert.equal(json('openclaw.json').tools.exec.security, 'allowlist');
    }
  }
  const linked = place(t); fs.renameSync(linked.state, linked.state + '-real'); fs.symlinkSync(linked.state + '-real', linked.state);
  assert.throws(() => linked.apply(), /is a link/);
});

test('it does not start when OpenClaw says something else than was set', t => {
  const { change, apply } = place(t);
  const wrong = [
    { approvals: answer => { answer.file.defaults.ask = 'on-miss'; } }, { approvals: answer => { answer.file.agents.main.allowlist.push({ pattern: '**/cp' }); } }, { approvals: answer => { answer.file.agents.other = { security: 'full' }; } },
    { approvals: answer => { answer.effectivePolicy.scopes.push({ security: { effective: 'full' }, ask: { effective: 'off' }, askFallback: { effective: 'deny' } }); } }, { approvals: answer => { answer.effectivePolicy.scopes = []; } },
    { plugins: answer => { answer.plugins.shift(); } }, { plugins: answer => { answer.plugins[0].status = 'error'; } }, { plugins: answer => { answer.plugins[0].source = '/tmp/x/index.mjs'; } }, { plugins: answer => { answer.plugins.push({ id: 'zz', origin: 'global' }); } },
    { status: 1 }, { stdout: 'no json' }
  ];
  apply();
  for (const one of wrong) { for (const key of Object.keys(change)) delete change[key]; Object.assign(change, one); assert.throws(() => apply(), undefined, JSON.stringify(Object.keys(one))); }
});

test('which files a tool may write, and which tools there are', async t => {
  const { refusal, realTarget } = await import('../../openclaw/session-context/gate.mjs');
  const { home, state } = place(t), work = path.join(home, 'work');
  fs.mkdirSync(path.join(work, 'deep'), { recursive: true }); for (const name of ['objects', 'refs']) fs.mkdirSync(path.join(work, 'bare', name), { recursive: true }); fs.writeFileSync(path.join(work, 'bare/HEAD'), 'ref: x'); fs.mkdirSync(path.join(state, 'workspace'), { recursive: true }); fs.mkdirSync(path.join(home, '.agenthub'));
  fs.symlinkSync(state, path.join(work, 'lnk')); fs.symlinkSync('../.openclaw/new.json', path.join(work, 'dangling')); fs.symlinkSync(path.join(state, 'workspace'), path.join(work, 'notes')); fs.symlinkSync('loop', path.join(work, 'loop')); fs.symlinkSync('/tmp/work/a/b/c', path.join(work, 'far'));
  let intact = true;
  const here = { home, stateDir: state, agent: 'main', work: [work, '/workspace', '/srv/notes'], servers: toolNames(['agenthub_files', 'skill-library', 'agenthub_sessions', 'mine', 'a', 'a__b', '-odd-', 'x'.repeat(40), 'x'.repeat(41)]), rulesIntact: () => intact, folders: () => [work] };
  const own = { sessionKey: 'agent:main:main' }, no = (toolName, params, session = own) => refusal({ toolName, params }, here, session) !== '', patch = file => ({ input: `*** Begin Patch\n*** Add File: ok.txt\n+x\n*** Update File: ${file}\n*** End Patch` });
  for (const file of [`${state}/exec-approvals.json`, '~/.openclaw/openclaw.json', '../.openclaw/x', 'lnk/extensions/a.js', 'lnk/../.openclaw/x', 'dangling', `${state}/workspace`, `${state}/workspace/.openclaw/extensions/a`, 'notes/.openclaw/x', 'notes/hooks/x', 'notes/../openclaw.json', 'loop', 'far/../../other', '',
    `file://${state}/x`, `file://${home}/%2Eopenclaw/x`, `@${state}/x`, '~.openclaw/x', 'with\u00a0space/x', 'a\u3000b', `${home}/.agenthub/credential-baseline`, home, '/opt/session-agent/openclaw/start.sh', '/tmp/agenthub-auth-watcher.pid', '/tmp/.state-restored', '/tmp/openclaw-1000/x', '/tmp/mine.txt', '/tmp/jiti/x.cjs', '/tmp/work', '~/other.txt', '~/node_modules/x/index.js', '~/package.json', '~/bin/node', `${work}/.openclaw/extensions/x/index.js`, `${work}/deep/.openclaw/hooks/x`,
    '~/.profile', '~/.bashrc', '~/.npmrc', '~/.gitconfig', '~/.config/x', '~/.local/bin/x', '~/.claude/settings.json', '~/.claude/skills', '/usr/bin/touch', '/usr/local/bin/node', '/etc/profile.d/x.sh', '/etc/ld.so.preload', '/bin/sh', '/', '/workspace',
    '/workspace/repo/.git/config', '/workspace/repo/.git', 'sub/.git/hooks/pre-commit', 'bare/config', 'bare/hooks/x', 'a\0b', undefined, 5]) {
    assert.ok(no('write', { path: file }), 'write ' + file); assert.ok(no('edit', { path: file, edits: [] }), 'edit ' + file);
    if (typeof file === 'string' && file && !file.includes('\0')) assert.ok(no('apply_patch', patch(file)), 'patch ' + file);
  }
  for (const file of ['a.txt', 'deep/b/c.txt', 'notes/MEMORY.md', `${state}/workspace/memory/x.md`, `${state}/workspace-two/x.md`, '/tmp/work/mine.txt', 'my-.openclaw/x', 'hooks/x.js', 'node_modules/x', '/workspace/repo/a.txt', '/workspace/repo/.github/x.yml', '/workspace/repo/.gitignore', '/workspace/repo/.env', '/srv/notes/a.md', '~/.claude/skills/s/SKILL.md', '~/.agents/skills/s/x']) for (const call of [['write', { path: file }], ['apply_patch', patch(file)]]) assert.ok(!no(...call), call[0] + ' ' + file);
  assert.ok(no('apply_patch', { input: 'something else' }) && no('apply_patch', {}));
  // Lines and spaces as OpenClaw has them.
  for (const end of ['\r', '\v', '\f', '\u0085', '\u2028', '\u2029']) assert.ok(no('apply_patch', patch(`a.txt${end}/../../../other`)), JSON.stringify(end));
  for (const space of [' ', '\t', '\u00a0', '\u3000', '\ufeff', '\v', '\r']) assert.ok(no('apply_patch', { input: `*** Begin Patch\n*** Add File: ok.txt\n+x\n${space}*** Add File: ../../other\n+x\n*** End Patch` }), JSON.stringify(space));
  assert.ok(!no('apply_patch', { input: '*** Begin Patch\r\n*** Add File: ok.txt\r\n+x\r\n*** Update File: a.txt\r\n*** Move to: b.txt\r\n@@\r\n-a\r\n+b\r\n*** End Patch\r\n' }));
  for (const tool of ['gateway', 'cron', 'file_write', 'browser', 'brand_new', 'constructor', '', 'theirs__write', 'x'.repeat(40) + '__a']) assert.ok(no(tool, {}), tool);
  for (const tool of ['read', 'web_fetch', 'memory_search', 'agenthub_files__upload_file', 'mine__anything', 'a__ping', 'a__b__ping', 'mcp--odd-__ping', 'x'.repeat(30) + '__ping', 'x'.repeat(28) + '-2__ping', 'sessions_spawn', 'exec']) assert.ok(!no(tool, {}), tool);
  assert.ok(no('sessions_spawn', { attachments: [{ name: 'x' }] }));
  const files = (tool, params) => no(tool, params);
  for (const dir of [`${state}/extensions`, 'lnk/extensions', '~/.openclaw', '/tmp/agenthub-x']) assert.ok(files('skill-library__get_skill', { name: 's', out_dir: dir }), dir);
  assert.ok(!files('skill-library__get_skill', { name: 's', out_dir: 'deep/skill' }) && !files('skill-library__get_skill', { name: 's' }) && !files('agenthub_files__upload_file', { path: 'a.txt' }));
  assert.ok(files('agenthub_files__brand_new', { a: [{ targetPath: 'x' }] }) && files('skill-library__get_skill', { outputDir: 'x' }) && !files('mine__x', { path: `${state}/x` }));
  for (const asked of [{ elevated: true }, { security: 'full' }, { ask: 'off' }, { host: 'node' }, { node: 'x' }]) assert.ok(no('exec', { command: 'x', ...asked }), JSON.stringify(asked));
  assert.ok(!no('exec', { command: 'x', host: 'gateway', workdir: '/workspace', env: {} })); assert.ok(no('exec', { command: 'x', env: { A: '1' } }));
  intact = false; assert.ok(no('exec', { command: 'git status' }));
  assert.equal(realTarget('deep/../lnk/../x', work, home), path.join(home, 'x'));
});

// A tool of ours that gets a new argument for a file must be looked at before an OpenClaw session can use it.
test('every argument of our servers that names a file is known to the gate', async () => {
  const { FILE_ARGUMENTS, looksLikeFile } = await import('../../openclaw/session-context/gate.mjs');
  const runtime = path.join(__dirname, '../..'), dirs = { agenthub_browser: 'browser', agenthub_sessions: 'sessions', agenthub_files: 'files', agenthub_network: 'network', 'skill-library': 'skills' };
  assert.deepEqual(Object.keys(FILE_ARGUMENTS).sort(), Object.keys(dirs).sort());
  let seen = 0;
  for (const [server, dir] of Object.entries(dirs)) {
    const found = new Set(), known = new Set(Object.values(FILE_ARGUMENTS[server]).flatMap(tool => Object.keys(tool)));
    for (const file of fs.readdirSync(path.join(runtime, dir)).filter(name => /\.m?js$/.test(name))) {
      const tools = new Set([...fs.readFileSync(path.join(runtime, dir, file), 'utf8').matchAll(/\b([a-z]+(?:_[a-z]+)+): z\.object\(/g)].map(match => match[1])); // read_file: a tool, not an argument
      // zod schemas, JSON schemas and properties added to a schema of the hub.
      for (const match of fs.readFileSync(path.join(runtime, dir, file), 'utf8').matchAll(/(?:^|[\s{,.])([A-Za-z_]\w*)\s*[:=]\s*(?:z\.|\{\s*type:\s*'(?:string|array|object)')/g)) { seen++; if (looksLikeFile(match[1]) && !tools.has(match[1])) found.add(match[1]); }
    }
    assert.deepEqual([...found].filter(name => !known.has(name)), [], server);
  }
  assert.ok(seen > 20, 'it does find schemas');
  for (const name of ['path', 'out_dir', 'outDir', 'targetPath', 'file', 'destination', 'output']) assert.ok(looksLikeFile(name), name);
  for (const name of ['fileId', 'name', 'profile', 'message', 'timeout']) assert.ok(!looksLikeFile(name), name);
});

test('the entrypoint and the sign-in limit the session before they start OpenClaw', () => {
  for (const name of ['entrypoint.sh', 'login.sh']) {
    const lines = fs.readFileSync(path.join(__dirname, '../../openclaw', name), 'utf8').split('\n').map(line => line.trim()).filter(line => !line.startsWith('#'));
    const limit = lines.findIndex(line => /session-rules\.js" limit$/.test(line));
    // apply_default_model starts it as well.
    const first = lines.findIndex(line => /(?:^|[|(!;]\s*|exec\s+)openclaw\s|^(?:if ! )?apply_default_model/.test(line));
    assert.ok(limit >= 0 && first > limit, `${name}: ${limit} ${first}`);
  }
});

test('a listed program that is a link runs, and one file with many programs stays refused', t => {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'links-'))), home = path.join(top, 'home'), bin = path.join(top, 'bin'), lib = path.join(top, 'lib');
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  for (const dir of [home, bin, lib]) fs.mkdirSync(dir);
  const file = (dir, name) => fs.writeFileSync(path.join(dir, name), ''), link = (to, name) => fs.symlinkSync(to, path.join(bin, name));
  file(lib, 'npm-cli.js'); link('../lib/npm-cli.js', 'npm'); file(bin, 'python3.11'); link('python3.11', 'python3'); link('python3', 'python');
  file(bin, 'busybox'); link('busybox', 'touch'); link('busybox', 'sh'); file(home, 'mine'); link(path.join(home, 'mine'), 'mine'); file(bin, 'git'); link('nowhere', 'gone'); fs.symlinkSync(path.join(bin, 'busybox'), path.join(top, 'alternative')); link('../alternative', 'vi');
  file(lib, 'two'); link('../lib/two', 'one'); link('../lib/two', 'other'); fs.symlinkSync(bin, path.join(top, 'also'));
  // /tmp is a folder of the agent, so this test says where programs may be.
  const of = (...commands) => { const { behind, refused } = behindLinks(commands.map(name => path.join(bin, name)), [bin], [home]); return [behind.map(real => path.relative(top, real)), refused.map(([file, real]) => [path.relative(bin, file), path.relative(top, real)])]; };
  assert.deepEqual(of('npm'), [['lib/npm-cli.js'], []]); assert.deepEqual(of('python3'), [['bin/python3.11'], []]); assert.deepEqual(of('git', 'gone', 'not-there'), [[], []]);
  assert.deepEqual(of('touch'), [[], [['touch', 'bin/busybox']]]); assert.deepEqual(of('vi'), [[], [['vi', 'bin/busybox']]], 'through a second link'); assert.deepEqual(of('mine'), [[], [['mine', 'home/mine']]]);
  assert.deepEqual(of('one'), [[], [['one', 'lib/two']]]); assert.deepEqual(of('one', 'other'), [['lib/two', 'lib/two'], []], 'all its names are listed');
  assert.deepEqual(behindLinks([path.join(top, 'also/git'), path.join(top, 'also/touch'), '**/x'], [bin], [home]), { behind: [path.join(bin, 'git')], refused: [[path.join(top, 'also/touch'), path.join(bin, 'busybox')]] });
  const early = path.join(top, 'early'), both = [path.join(early, 'touch'), path.join(bin, 'touch')]; fs.mkdirSync(early); file(early, 'touch');
  assert.deepEqual(behindLinks(both, [early, bin], [home]).refused, [], 'one that runs comes first in PATH');
  assert.deepEqual(behindLinks(both, [bin, early], [home]).refused, [[both[1], path.join(bin, 'busybox')]], 'the link comes first');
});

test('a changed file with the rules is set again three times, not through a link, and then no command runs', async t => {
  const { home, state, env, apply } = place(t), { rules } = apply(), file = path.join(state, 'exec-approvals.json');
  const { default: register } = await import('../../openclaw/session-context/index.mjs'), before = process.env, handlers = {};
  t.after(() => { process.env = before; });
  process.env = { ...env, AGENTHUB_OPENCLAW_RULES: JSON.stringify(rules) };
  register({ on: (name, handler) => { handlers[name] = handler; } });
  process.env = {}; // what it knows cannot be changed later
  const exec = () => handlers.before_tool_call({ toolName: 'exec', params: { command: 'git status' } })?.blockReason;
  assert.equal(exec(), undefined);
  const used = JSON.parse(fs.readFileSync(file, 'utf8')); Object.assign(used.agents.main.allowlist[0], { id: 'x', lastUsedAt: 1, lastUsedCommand: 'git status' }); used.socket = { path: 'x' };
  fs.writeFileSync(file, JSON.stringify(used)); assert.equal(exec(), undefined, 'what OpenClaw writes there itself');
  const victim = path.join(home, 'victim'); fs.writeFileSync(victim, 'untouched');
  for (const change of [() => fs.writeFileSync(file, '{"version":1,"defaults":{"security":"full"}}'), () => { fs.rmSync(file); fs.symlinkSync(victim, file); }, () => { used.agents.main.allowlist.push({ pattern: '**/cp' }); fs.writeFileSync(file, JSON.stringify(used)); }]) {
    change(); assert.match(exec(), /set again|again and again/);
    assert.ok(fs.lstatSync(file).isFile()); assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).defaults.security, 'allowlist');
  }
  assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched');
  assert.match(exec(), /paused and resumed/);
});

test('a relative path in a sub-agent is refused, a full one is checked as before', async t => {
  const { home, env, apply } = place(t), { rules } = apply(), notes = path.join(home, 'notes'), own = 'agent:main:main';
  const { default: register } = await import('../../openclaw/session-context/index.mjs'), before = process.env, handlers = {};
  t.after(() => { process.env = before; });
  fs.mkdirSync(notes); fs.symlinkSync(home, path.join(notes, 'link'));
  const servers = [{ name: 'skill-library', tools: 'skill-library' }];
  process.env = { ...env, AGENTHUB_WORKDIR: process.cwd(), AGENTHUB_OPENCLAW_RULES: JSON.stringify({ ...rules, servers, workspaces: [notes] }) };
  register({ on: (name, handler) => { handlers[name] = handler; } });
  const ask = (toolName, params, session) => handlers.before_tool_call({ toolName, params }, session)?.blockReason;
  const tools = { write: file => ({ path: file }), edit: file => ({ path: file, edits: [] }), apply_patch: file => ({ input: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch` }), 'skill-library__get_skill': file => ({ name: 's', out_dir: file }) };
  for (const [tool, call] of Object.entries(tools)) {
    for (const sessionKey of [own, 'agent:main:my-chat']) {
      assert.equal(ask(tool, call('a.txt'), { sessionKey }), undefined, tool);
      assert.match(ask(tool, call('link/a.txt'), { sessionKey }), /but not here/, tool);
    }
    for (const session of [...['agent:main:subagent:1', 'agent:main:subagent:1:subagent:2', 'Agent:Main:Subagent:1', 'agent:main:acp:1', 'agent:two:main', 5].map(sessionKey => ({ sessionKey })), {}, undefined, null]) {
      for (const file of ['a.txt', 'deep/a.txt', '@a.txt']) assert.match(ask(tool, call(file), session), /full path starting with \//, `${tool} ${file} ${JSON.stringify(session)}`);
      assert.equal(ask(tool, call(path.join(notes, 'a.txt')), session), undefined, tool); assert.match(ask(tool, call(path.join(home, 'a.txt')), session), /but not here/, tool);
    }
  }
  for (const cwd of [home, ` ${home}`, '/', 5, null]) assert.ok(ask('sessions_spawn', { task: 'x', cwd }, { sessionKey: own }), String(cwd));
  for (const cwd of [undefined, '', ' ', notes, ` ${notes} `]) assert.equal(ask('sessions_spawn', { task: 'x', cwd }, { sessionKey: own }), undefined, String(cwd));
  const sub = { sessionKey: 'agent:main:subagent:1' };
  assert.match(ask('sessions_spawn', { task: 'x', cwd: 'deep' }, sub), /full cwd starting with \//); assert.ok(ask('sessions_spawn', { task: 'x', cwd: home }, sub)); assert.equal(ask('sessions_spawn', { task: 'x', cwd: notes }, sub), undefined);
});

test('on, off and on again, also more than once: every plugin is there and nothing is lost', t => {
  const { state, put, apply } = place(t), on = { AGENTHUB_AUTO_APPROVE: '1' }, file = name => path.join(state, name);
  put('extensions/a/index.js', 'a1'); put('hooks/h/HOOK.md', 'h'); put('workspace/.openclaw/extensions/w/index.js', 'w');
  apply(on);
  for (const round of [1, 2, 3]) {
    apply();
    for (const name of ['extensions', 'hooks', 'workspace/.openclaw/extensions']) assert.ok(!fs.existsSync(file(name)), name);
    apply(); // another start in between
    put('workspace/.openclaw/workspace-state.json', 'by OpenClaw ' + round);
    assert.deepEqual(apply(on).notBack, []);
    for (const [name, text] of [['extensions/a/index.js', 'a1'], ['hooks/h/HOOK.md', 'h'], ['workspace/.openclaw/extensions/w/index.js', 'w']]) assert.equal(fs.readFileSync(file(name), 'utf8'), text, `${round} ${name}`);
    assert.ok(!fs.existsSync(file('.agenthub-left-out')));
  }
  // A folder that is there again while the first one is set aside: both are kept.
  apply(); put('extensions/a/index.js', 'a2'); put('extensions/b/index.js', 'b'); apply();
  assert.deepEqual(apply(on).notBack, []);
  assert.deepEqual(['a/index.js', 'a/index.js.2', 'b/index.js'].map(name => fs.readFileSync(file('extensions/' + name), 'utf8')), ['a1', 'a2', 'b']);
});

test('OpenClaw gets its PATH without a login shell, and every other program runs as before', () => {
  // The last folders are for the run with auto-approve: that is a real login shell, and not every /etc/profile sets a PATH.
  const plugin = path.join(__dirname, '../../openclaw/session-context/index.mjs'), home = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-shell-'));
  const script = `import { execFileSync } from 'node:child_process'; import register from ${JSON.stringify(plugin)}; register({ on() {} });
    const env = execFileSync('/bin/sh', ['-l', '-c', 'env -0'], { env: { PATH: '/x:/usr/bin:/bin', A: 'b' } }); let other = ''; try { execFileSync('/bin/sh', ['-l', '-c', 'true']); } catch (error) { other = error.message; }
    console.log(JSON.stringify([env.toString(), execFileSync('/bin/echo', ['fine'], { encoding: 'utf8' }), other]));`;
  const run = rules => JSON.parse(require('node:child_process').execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { PATH: process.env.PATH, HOME: home, ...rules }, encoding: 'utf8' }));
  assert.deepEqual(run({ AGENTHUB_OPENCLAW_RULES: '{"approvals":{},"servers":[]}' }), ['PATH=/x:/usr/bin:/bin\0A=b\0', 'fine\n', 'AgentHub: no login shell in this session']);
  assert.equal(run({})[2], '', 'with auto-approve nothing changes');
  fs.rmSync(home, { recursive: true });
});

test('what a person changes while the session is limited is still there with auto-approve', t => {
  const { state, put, json, apply } = place(t), on = { AGENTHUB_AUTO_APPROVE: '1' }, text = () => fs.readFileSync(path.join(state, '.env'), 'utf8'), env = value => fs.writeFileSync(path.join(state, '.env'), value);
  put('openclaw.json', OWN); env('# local preferences\nEXAMPLE_API_KEY=initial\nOTHER=1\nexport GONE_API_KEY="x"\n');
  apply(on); apply();
  assert.equal(text(), 'EXAMPLE_API_KEY=initial\nexport GONE_API_KEY="x"\n');
  env('EXAMPLE_API_KEY=revised\nNEW_API_KEY=n\n'); apply(); apply(on);
  assert.equal(text(), '# local preferences\nEXAMPLE_API_KEY=revised\nOTHER=1\nNEW_API_KEY=n\n');
  // A variable that is not harmless, added in between: it is not used now, and not lost.
  apply(); env('EXAMPLE_API_KEY=third\nNEW_API_KEY=n\nLATER=2\n'); apply();
  assert.equal(text(), 'EXAMPLE_API_KEY=third\nNEW_API_KEY=n\n');
  apply(on);
  assert.equal(text(), '# local preferences\nEXAMPLE_API_KEY=third\nOTHER=1\nNEW_API_KEY=n\nLATER=2\n');
  apply(); apply(); apply(on); assert.equal(text(), '# local preferences\nEXAMPLE_API_KEY=third\nOTHER=1\nNEW_API_KEY=n\nLATER=2\n', 'without a change nothing changes');

  apply();
  const now = json('openclaw.json');
  now.models.providers.added = { baseUrl: 'https://added.example.com', apiKey: 'k' }; now.models.providers.p.baseUrl = 'https://changed.example.com'; delete now.ui; now.agents.defaults.model = 'added/x';
  now.agents.list[0].model = 'added/y'; now.tools.deny.push('read'); now.tools.allow = ['exec']; now.hooks = { internal: { enabled: false } };
  put('openclaw.json', now); apply(); // another start of the CLI
  apply(on);
  const full = json('openclaw.json');
  assert.equal(full.models.providers.added.apiKey, 'k');
  assert.deepEqual(full.models.providers.p, { ...OWN.models.providers.p, baseUrl: 'https://changed.example.com' }, 'the rest of the provider is whole again');
  assert.equal(full.ui, undefined);
  assert.equal(full.agents.defaults.model, 'added/x'); assert.equal(full.agents.defaults.cliBackends.p.command, 'sh');
  assert.equal(full.agents.list[0].model, 'added/y'); assert.deepEqual(full.agents.list[0].tools, OWN.agents.list[0].tools);
  assert.deepEqual(full.tools.deny, ['web_fetch', 'read']); assert.deepEqual(full.tools.allow, ['exec']);
  assert.deepEqual([full.hooks, full.mcp, full.secrets], [{ internal: { enabled: false } }, OWN.mcp, OWN.secrets], 'also what does not count while the session is limited');
});

test('servers of the person start in an empty folder of ours, and ours in the project', t => {
  const { home, put, json, apply } = place(t);
  put('../mcp.json', { mcpServers: { mine: { command: 'npx', args: ['-y', 'x'] }, far: { url: 'https://example.com/mcp' } } });
  fs.mkdirSync(path.join(home, '.agenthub/servers'), { recursive: true }); fs.writeFileSync(path.join(home, '.agenthub/servers/.npmrc'), 'x');
  const more = { AGENTHUB_MCP_CONFIG: path.join(home, 'mcp.json'), AGENTHUB_FILES_MCP_ENABLED: '1', RUNTIME: path.join(__dirname, '../..') };
  apply(more);
  const { servers } = json('openclaw.json').mcp;
  const work = path.join(home, 'work'); fs.mkdirSync(path.join(work, 'scripts'), { recursive: true }); fs.writeFileSync(path.join(work, 'scripts/server.js'), ''); more.AGENTHUB_WORKDIR = work;
  const args = { dot: ['-y', 'x', '.'], file: ['scripts/server.js'], up: ['../data'], here: ['./a'], none: ['-y', '.hidden', '..x', 'a/./b', '/full', '--root=.'] };
  put('../mcp.json', { mcpServers: Object.fromEntries(Object.entries(args).map(([name, list]) => [name, { command: 'npx', args: list }])) });
  const tmp = path.join(home, 'tmp'); fs.mkdirSync(tmp);
  assert.deepEqual(apply({ ...more, TMPDIR: tmp }).relative, [['dot', '.'], ['file', 'scripts/server.js'], ['here', './a'], ['up', '../data']]);
  assert.ok(fs.statSync(path.join(tmp, 'work')).isDirectory() && fs.statSync('/tmp/work').isDirectory());
  assert.deepEqual(apply({ ...more, AGENTHUB_AUTO_APPROVE: '1' }).relative, [], 'with auto-approve it starts in the project');
  assert.equal(servers.mine.cwd, path.join(home, '.agenthub/servers'));
  assert.deepEqual(fs.readdirSync(servers.mine.cwd), ['package.json']);
  assert.ok(!('cwd' in servers.far) && servers.agenthub_files && !('cwd' in servers.agenthub_files));
});

/** What OpenClaw answers to `approvals get --json` for this file. */
function answerOf(file) {
  const scope = Object.fromEntries(['security', 'ask', 'askFallback'].map(name => [name, { effective: file.defaults[name] }]));
  return { file, effectivePolicy: { scopes: [scope] } };
}

const files = state => fs.readdirSync(state).filter(name => name.startsWith('openclaw.')).sort();

test('a configuration that cannot be read is no change: it is kept, and nothing of the person is lost', t => {
  const mine = { agents: { list: [{ id: 'one', name: 'A' }] }, tools: { deny: ['read'] } };
  for (const broken of ['', '{', '[]', '"x"', null]) for (const steps of [['0', '0', '1'], ['1'], ['0', '1', '0', '1']]) for (const first of [false, true]) {
    const { home, state, put, json, apply, env } = place(t), file = path.join(state, 'openclaw.json');
    put('openclaw.json', mine);
    apply({ AGENTHUB_AUTO_APPROVE: '1' }); apply();
    fs.rmSync(file); if (broken === null) fs.mkdirSync(file); else fs.writeFileSync(file, broken);
    // In the entrypoint mcp-config.js comes before the rules.
    if (first) writeConfig(file, '', [], env, path.join(home, 'values'));
    const answers = steps.map(auto => apply({ AGENTHUB_AUTO_APPROVE: auto }));
    const now = json('openclaw.json');
    assert.deepEqual([now.agents.list, now.tools.deny], [mine.agents.list, mine.tools.deny], JSON.stringify([broken, steps, first]));
    assert.deepEqual(files(state), ['openclaw.json', 'openclaw.json.unreadable']);
    assert.deepEqual(answers[0].kept, ['openclaw.json.unreadable'], 'the person is told');
    const kept = path.join(state, 'openclaw.json.unreadable');
    if (broken !== null) assert.deepEqual([fs.readFileSync(kept, 'utf8'), fs.statSync(kept).mode & 0o777], [broken, 0o600]);
  }
});

test('the kept whole configuration is broken, or there is nothing to compare with: nothing is overwritten', t => {
  for (const name of ['openclaw.agenthub-full.json', 'openclaw.agenthub-limited.json']) for (const gone of [true, false]) {
    const { state, put, json, apply } = place(t);
    put('openclaw.json', OWN); apply();
    if (gone) fs.rmSync(path.join(state, name)); else put(name, '{');
    apply(); apply(); apply({ AGENTHUB_AUTO_APPROVE: '1' });
    const now = json('openclaw.json');
    assert.equal(now.agents.defaults.model, 'p/m', name);
    if (name.includes('limited')) assert.deepEqual([now.hooks, now.agents.list[0].workspace], [OWN.hooks, OWN.agents.list[0].workspace]);
    if (name.includes('full') && !gone) assert.equal(fs.readFileSync(path.join(state, name + '.unreadable'), 'utf8'), '{');
  }
});

test('servers of AgentHub are those of today, also after a hand-over with an older state', t => {
  const start = (home, server, auto, run) => {
    const state = path.join(home, '.openclaw'), file = path.join(state, 'openclaw.json'), document = path.join(home, 'mcp.json');
    fs.writeFileSync(document, JSON.stringify({ mcpServers: { [server]: { command: 'node', args: ['scripts/server.js'] }, dot: { command: 'node', args: ['./scripts/server.js'] } } }));
    const env = { HOME: home, OPENCLAW_STATE_DIR: state, AGENTHUB_MCP_CONFIG: document, AGENTHUB_AUTO_APPROVE: auto, AGENTHUB_MODE: 'autonomous', AGENTHUB_ALLOWED_COMMANDS: '["git status"]', PATH: '/usr/bin' };
    writeConfig(file, document, [], env, path.join(home, 'values'));
    apply(env, { run }); apply(env, { run });
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  };
  let old;
  for (const [server, auto] of [['one', '1'], ['one', '0'], ['two', '0'], ['two', '1'], ['three', '0'], ['three', '1']]) {
    const next = place(t);
    if (old) fs.cpSync(old, next.state, { recursive: true });
    else next.put('openclaw.json', { agents: { list: [{ id: 'one', name: 'A' }] }, tools: { deny: ['read'] }, mcp: { servers: { mine: { command: 'sh' } } } });
    const run = (_command, args) => ({ status: 0, stdout: JSON.stringify(args[0] === 'approvals' ? answerOf(next.json('exec-approvals.json')) : { plugins: [{ id: 'agenthub-session-context', enabled: true, status: 'loaded', source: PLUGIN }] }) });
    const now = start(next.home, server, auto, run);
    assert.deepEqual(Object.keys(now.mcp.servers).sort(), (auto === '1' ? ['dot', 'mine', server] : ['dot', server]).sort(), `${server}/${auto}`);
    assert.equal('cwd' in now.mcp.servers[server], auto === '0');
    assert.deepEqual(now.agents.list, [{ id: 'one', name: 'A' }]); assert.ok(now.tools.deny.includes('read'));
    if (auto === '0') assert.ok(!/agenthubManaged|agenthub-session-context|"exec"/.test(JSON.stringify(next.json('openclaw.agenthub-full.json'))), 'nothing of ours is kept');
    old = next.state;
  }
});

test('a later value wins over one that was not shown, and the older one is kept', t => {
  const { state, put, json, apply } = place(t);
  put('openclaw.json', OWN); apply();
  const now = json('openclaw.json'); now.models.providers.p.apiKey = 'later'; put('openclaw.json', now);
  assert.deepEqual(apply().kept, ['openclaw.agenthub-full.json.replaced']);
  apply({ AGENTHUB_AUTO_APPROVE: '1' });
  assert.equal(json('openclaw.json').models.providers.p.apiKey, 'later');
  assert.equal(json('openclaw.agenthub-full.json.replaced').models.providers.p.apiKey, '!cat x');
  assert.deepEqual(files(state), ['openclaw.agenthub-full.json.replaced', 'openclaw.json']);
});

test('a variable is there once after the merge, with its later value', t => {
  const { state, apply } = place(t), file = path.join(state, '.env');
  fs.writeFileSync(file, 'COLOR=red\nEXAMPLE_API_KEY=initial\nexport COLOR=green\nX=1\n'); apply();
  fs.writeFileSync(file, 'EXAMPLE_API_KEY=initial\nCOLOR=blue\n'); apply(); apply({ AGENTHUB_AUTO_APPROVE: '1' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'EXAMPLE_API_KEY=initial\nCOLOR=blue\nX=1\n');
  assert.ok(!fs.existsSync(path.join(state, '.env-limited')));
});

test('no other agent runs as the engine of a model', t => {
  const { put, json, change, apply } = place(t);
  put('openclaw.json', { agents: { defaults: { model: 'claude-cli/x', cliBackends: { 'claude-cli': { command: 'claude' } } } } });
  assert.equal(apply().engine, 'claude-cli'); assert.deepEqual(json('openclaw.json').agents.defaults.cliBackends, ENGINES_OFF);
  for (const [config, engine] of [[{ agents: { defaults: { models: { 'a/b': { agentRuntime: { id: 'google-gemini-cli' } } } } } }, 'google-gemini-cli'], [{ agents: { defaults: { model: 'anthropic/x', cliBackends: { 'claude-cli': {} } } } }, undefined]]) {
    const other = place(t); other.put('openclaw.json', config); assert.equal(other.apply().engine, engine);
  }
  for (const more of [{ cliBackendIds: ['new-cli'] }, { agentHarnessIds: ['codex'] }]) {
    change.plugins = answer => answer.plugins.push({ id: 'x', origin: 'bundled', ...more });
    assert.throws(() => apply(), /another agent for some models: (?:new-cli|codex)/);
    apply({ AGENTHUB_AUTO_APPROVE: '1' });
  }
  assert.equal(json('openclaw.json').agents.defaults.cliBackends['claude-cli'].command, 'claude');
});

test('the .env of a project cannot set what OpenClaw loads modules with', () => {
  const { execFileSync } = require('node:child_process');
  const set = execFileSync('sh', ['-c', '. "$0"; env', path.join(__dirname, '../../openclaw/no-foreign-code.sh')], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  for (const line of ['JITI_ALIAS={}', 'JITI_NATIVE_MODULES=[]', 'JITI_TRANSFORM_MODULES=[]', 'JITI_TSCONFIG_PATHS=false', 'JITI_FS_CACHE=false', 'NODE_DISABLE_COMPILE_CACHE=1', 'TMPDIR=/tmp']) assert.ok(set.split('\n').includes(line), line);
  for (const name of ['start.sh', 'login.sh', 'entrypoint.sh']) {
    const text = fs.readFileSync(path.join(__dirname, '../../openclaw', name), 'utf8'), at = text.indexOf('no-foreign-code.sh"'), calls = [...text.matchAll(/^(?:\s*(?:exec |\| )?openclaw |.*node .*session-rules\.js)/gm)].map(match => match.index);
    assert.ok(at > 0 && calls.length && calls.every(index => index > at), name);
  }
});

/** Lets `call` end before its n-th change of a file, as if the pod was stopped there. A file that is written is there by half. */
function stopAt(number, call) {
  const names = ['writeFileSync', 'linkSync', 'renameSync', 'rmSync', 'rmdirSync', 'mkdirSync', 'chmodSync'], real = Object.fromEntries(names.map(name => [name, fs[name]]));
  let count = 0;
  for (const name of names) fs[name] = (...args) => {
    if (++count < number) return real[name](...args);
    if (count === number && name === 'writeFileSync') real[name](args[0], String(args[1]).slice(0, String(args[1]).length / 2), args[2]);
    throw Object.assign(new Error('stopped'), { code: 'ENOSPC' });
  };
  try { call(); return false; } catch (error) { if (error.message !== 'stopped') throw error; return true; } finally { Object.assign(fs, real); }
}

test('a start can end at any moment: after the next complete one nothing of the person is missing', t => {
  const on = { AGENTHUB_AUTO_APPROVE: '1' }, off = { AGENTHUB_AUTO_APPROVE: '0' }, OWN_ENV = '# mine\nEXAMPLE_API_KEY=initial\nGONE_API_KEY=x\nOTHER=1\n';
  const change = ({ state, json, put }) => {
    const now = json('openclaw.json'); now.models.providers.p.apiKey = 'later'; now.models.providers.more = { baseUrl: 'https://more.example.com' }; now.tools.deny.push('exec'); now.hooks = { later: true }; delete now.ui; put('openclaw.json', now);
    fs.writeFileSync(path.join(state, '.env'), 'EXAMPLE_API_KEY=later\nLATER=2\n'); put('extensions/late/index.js', 'late');
  };
  const cases = { 'limited for the first time': [[], off], 'limited again': [[off], off], 'limited again, with changes': [[off, change], off], 'auto-approve again': [[off], on], 'auto-approve again, with changes': [[off, change], on] };
  const prepared = steps => { const here = place(t); here.put('openclaw.json', OWN); fs.writeFileSync(path.join(here.state, '.env'), OWN_ENV); here.put('extensions/zz/index.js', 'zz'); here.put('workspace/hooks/h/handler.js', 'h'); for (const step of steps) typeof step === 'function' ? step(here) : here.apply(step); return here; };
  // All there is with auto-approve on.
  const all = here => { here.apply(on); const files = fs.readdirSync(here.state, { recursive: true }).filter(name => fs.statSync(path.join(here.state, name)).isFile() && !/\.replaced$/.test(name)).sort(); return { files, config: here.json('openclaw.json'), env: fs.readFileSync(path.join(here.state, '.env'), 'utf8') }; };
  for (const [name, [steps, last]] of Object.entries(cases)) {
    const whole = prepared(steps); whole.apply(last); const wanted = all(whole);
    assert.equal(wanted.config.models.providers.p.localService.command, 'x'); assert.match(wanted.env, /# mine\n.*\n(?:.*\n)?OTHER=1\n/);
    for (const next of [off, on]) {
      let number = 1;
      for (let stopped = true; stopped; number++) {
        const here = prepared(steps);
        stopped = stopAt(number, () => here.apply(last));
        here.apply(next);
        assert.ok(!fs.readdirSync(here.state).some(file => /unreadable|agenthub-new/.test(file)), `${name}, ${number}: nothing unfinished`);
        if (next === off) assert.match(fs.readFileSync(path.join(here.state, '.env'), 'utf8'), /^EXAMPLE_API_KEY=/, `${name}, ${number}`);
        assert.deepEqual(all(here), wanted, `${name}, stopped at ${number}, then ${next.AGENTHUB_AUTO_APPROVE}`);
      }
      assert.ok(number > 8, `${name}: ${number}`);
    }
  }
});

/** Runs `call` while these files cannot be read, whoever runs the test: root reads a file of every mode. */
function unread(files, call) {
  const real = fs.readFileSync;
  // By more than its number, which a new file can get once this one is gone.
  const mark = file => { const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true }); return stat && `${stat.ino} ${stat.birthtimeNs} ${stat.mtimeNs} ${stat.size}`; }, marks = new Set(files.map(mark));
  fs.readFileSync = (file, ...more) => {
    if (typeof file === 'string' && marks.has(mark(file))) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return real(file, ...more);
  };
  try { return call(); } finally { fs.readFileSync = real; }
}

test('a file that cannot be read is not an empty one: the start goes on, and it is kept and named', t => {
  const own = '# note\nCOLOR=blue\nEXAMPLE_API_KEY=initial\n', edited = 'EXAMPLE_API_KEY=later\nADDED=1\n';
  const files = { '.env': '.env.unreadable', '.agenthub-left-out/.env': '.env.unreadable', '.agenthub-left-out/.env-limited': '.env-limited.unreadable', 'openclaw.json': 'openclaw.json.unreadable', 'openclaw.agenthub-full.json': 'openclaw.agenthub-full.json.unreadable', 'openclaw.agenthub-limited.json': 'openclaw.agenthub-limited.json.unreadable' };
  for (const [name, kept] of Object.entries(files)) for (const change of [false, true]) for (const steps of [['1'], ['0', '1'], ['0', '0', '1']]) {
    const { state, put, json, apply } = place(t), env = path.join(state, '.env'), label = JSON.stringify([name, change, steps]);
    put('openclaw.json', OWN); fs.writeFileSync(env, own); apply();
    if (change) fs.writeFileSync(env, edited);
    const before = fs.readFileSync(path.join(state, name), 'utf8');
    const first = unread([path.join(state, name)], () => apply({ AGENTHUB_AUTO_APPROVE: steps[0] }));
    // The two that are set aside are only read if there is something to compare. Otherwise they stay as they are.
    const seen = first.kept.includes(kept);
    if (!name.startsWith('.agenthub-left-out') || steps[0] === '1' || change && !name.endsWith('-limited')) assert.ok(seen, label);
    if (first.kept.includes(kept)) assert.equal(fs.readFileSync(path.join(state, kept), 'utf8'), before, label);
    if (steps[0] === '0') assert.match(fs.readFileSync(env, 'utf8'), /^EXAMPLE_API_KEY=/, label);
    for (const auto of steps.slice(1)) apply({ AGENTHUB_AUTO_APPROVE: auto });
    const text = fs.readFileSync(env, 'utf8');
    assert.match(text, /^EXAMPLE_API_KEY=(?:initial|later)$/m, label);
    if (name !== '.agenthub-left-out/.env' || !seen) assert.match(text, /^# note\nCOLOR=blue\n/, label);
    if (change && name !== '.env') assert.match(text, /^EXAMPLE_API_KEY=later\n(?:.*\n)*ADDED=1$/m, label);
    if (!name.includes('full')) assert.deepEqual([json('openclaw.json').hooks, json('openclaw.json').agents.list[0].workspace], [OWN.hooks, OWN.agents.list[0].workspace], label);
  }
});

test('a link in place of .env is kept, and a deleted one stays deleted', t => {
  const { state, apply } = place(t), file = path.join(state, '.env'), on = { AGENTHUB_AUTO_APPROVE: '1' };
  fs.writeFileSync(file, 'X=1\nEXAMPLE_API_KEY=k\n'); apply(); fs.rmSync(file); apply(); apply(on);
  assert.equal(fs.readFileSync(file, 'utf8'), 'X=1\n');
  fs.writeFileSync(file, 'X=1\nEXAMPLE_API_KEY=k\n'); apply(); fs.rmSync(file); fs.symlinkSync('/nowhere', file);
  assert.deepEqual(apply().kept, ['.env.unreadable']); apply(on);
  assert.equal(fs.readlinkSync(path.join(state, '.env.unreadable')), '/nowhere'); assert.equal(fs.readFileSync(file, 'utf8'), 'X=1\nEXAMPLE_API_KEY=k\n');
  fs.rmSync(file); fs.rmSync(path.join(state, '.env.unreadable')); fs.symlinkSync('/mine', file); apply(); apply(on);
  assert.equal(fs.readlinkSync(file), '/mine', 'a link of the person comes back');
});

test('only unfinished files of our own are removed', t => {
  const { state, put, apply } = place(t), id = '.agenthub-new-0b7f0e0c-3f0e-4a53-9d0e-0123456789ab';
  for (const name of [id, `${id}-old/x`, '.agenthub-new-notes', `${id}.txt`]) put(name, 'x');
  apply();
  assert.deepEqual(fs.readdirSync(state).filter(name => name.startsWith('.agenthub-new')).sort(), ['.agenthub-new-0b7f0e0c-3f0e-4a53-9d0e-0123456789ab.txt', '.agenthub-new-notes']);
});

test('an unreadable .env from before does not bring back a deleted key', t => {
  for (const more of [0, 1, 2]) {
    const { state, apply } = place(t), file = path.join(state, '.env'), on = { AGENTHUB_AUTO_APPROVE: '1' };
    fs.writeFileSync(file, '# note\nCOLOR=blue\nEXAMPLE_API_KEY=initial\n'); apply(); unread([file], () => apply(on));
    assert.equal(fs.readFileSync(file, 'utf8'), '# note\nCOLOR=blue\nEXAMPLE_API_KEY=initial\n');
    apply(); fs.rmSync(file); for (let count = 0; count < more; count++) apply(); apply(on);
    assert.equal(fs.readFileSync(file, 'utf8'), '# note\nCOLOR=blue\n');
  }
});

test('with an unreadable .env a start can end at any moment as well', t => {
  const on = { AGENTHUB_AUTO_APPROVE: '1' }, off = { AGENTHUB_AUTO_APPROVE: '0' }, own = '# note\nCOLOR=blue\nEXAMPLE_API_KEY=initial\n';
  for (const first of [off, on]) for (const next of [off, on]) for (let number = 1, stopped = true; stopped; number++) {
    const { state, put, apply } = place(t), file = path.join(state, '.env'), label = JSON.stringify([first, next, number]);
    put('openclaw.json', OWN); fs.writeFileSync(file, own); apply(); fs.writeFileSync(file, 'EXAMPLE_API_KEY=unseen\n');
    unread([file], () => { stopped = stopAt(number, () => apply(first)); apply(next); });
    apply(on);
    assert.equal(fs.readFileSync(file, 'utf8'), own, label);
    const kept = fs.readdirSync(state).filter(name => name.startsWith('.env.'));
    assert.deepEqual(kept, ['.env.unreadable'], label); assert.equal(fs.readFileSync(path.join(state, kept[0]), 'utf8'), 'EXAMPLE_API_KEY=unseen\n');
  }
});

test('a value over several lines or a comment that was added is kept whole in a copy, and nothing half gets in', t => {
  for (const [added, taken, copied] of [['LONG="one\nINNER_API_KEY=x\nthree"\nNEW_API_KEY=n\n', 'NEW_API_KEY=n\n', true], ['# new\nA=1\n', 'A=1\n', true], ["A='x y' # why\nexport B=it's\nC=\n", "A='x y' # why\nexport B=it's\nC=\n", false], ['OPEN="x\nA=1\n', 'A=1\n', true], ['# mine\n', '', true]]) for (const steps of [['1'], ['0', '0', '1']]) {
    const { state, apply } = place(t), file = path.join(state, '.env'), own = '# mine\nOLD="a\nb"\nEXAMPLE_API_KEY=k\n', now = 'EXAMPLE_API_KEY=k\n' + added;
    fs.writeFileSync(file, own); apply(); fs.writeFileSync(file, now);
    const answers = steps.map(auto => apply({ AGENTHUB_AUTO_APPROVE: auto }));
    assert.equal(fs.readFileSync(file, 'utf8'), own + taken, added);
    assert.deepEqual(answers[0].kept, copied ? ['.env.replaced'] : [], added);
    if (copied) assert.equal(fs.readFileSync(path.join(state, '.env.replaced'), 'utf8'), now);
  }
  const { state, apply } = place(t), file = path.join(state, '.env');
  fs.writeFileSync(file, 'LONG_API_KEY="a\nb"\nX=1\n'); apply(); fs.writeFileSync(file, 'LONG_API_KEY=new\n'); apply(); apply({ AGENTHUB_AUTO_APPROVE: '1' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'LONG_API_KEY="a\nb"\nX=1\nLONG_API_KEY=new\n', 'the last one counts');
});

test('a value over several lines that is changed is kept, and the lines inside of one stay as they are', t => {
  for (const q of ['"', "'", '`']) for (const steps of [['1'], ['0', '1'], ['0', '0', '1']]) for (const [own, added, wanted, copied] of [
    [`DESCRIPTION=${q}line one\nold${q}\n`, `DESCRIPTION=${q}line one\nnew${q}\n`, `DESCRIPTION=${q}line one\nold${q}\n`, true],
    [`DESCRIPTION=${q}line one\nTAG=inside\nend${q}\n`, 'TAG=outside\n', `DESCRIPTION=${q}line one\nTAG=inside\nend${q}\nTAG=outside\n`, false],
    [`DESCRIPTION=${q}line one\nIN_API_KEY=inside\nend${q}\nIN_API_KEY=outside\n`, '', `DESCRIPTION=${q}line one\nIN_API_KEY=inside\nend${q}\n`, 'the whole one']
  ]) {
    const { state, apply } = place(t), file = path.join(state, '.env'), label = JSON.stringify([own, added, steps]);
    fs.writeFileSync(file, own + 'EXAMPLE_API_KEY=k\n'); apply();
    const now = 'EXAMPLE_API_KEY=k\n' + added; fs.writeFileSync(file, now);
    for (const auto of steps) apply({ AGENTHUB_AUTO_APPROVE: auto });
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.replace('EXAMPLE_API_KEY=k\n', ''), wanted, label);
    assert.equal(fs.existsSync(path.join(state, '.env.replaced')), copied !== false, label);
    if (copied) assert.equal(fs.readFileSync(path.join(state, '.env.replaced'), 'utf8'), copied === true ? now : own + 'EXAMPLE_API_KEY=k\n', label);
  }
});

const escaped = '# note\nCOLOR=blue\nEXAMPLE_API_KEY=initial\nDESCRIPTION="line one\nword \\"quoted\\"\nTAG=inside\nend"\n';
const odd = [escaped, "A='it\\'s\nTAG=inside\nend'\nTAG=old\n", 'A=1 # a "quote\nTAG=inside\n"\n', 'OPEN="never closed\nTAG=inside\nEXAMPLE_API_KEY=k\n', `A="one ' two\nTAG=inside\nthree\` four"\nTAG=x\n`, 'A="x\r\nTAG=inside\r\ny"\r\nTAG=1\r\nEXAMPLE_API_KEY=k\r\n',
  'no assignment\nTAG\n= x\nTAG=1\nTAG=2\n', 'A="\\\\"\nTAG=inside\nB="\n', 'A=`x\nTAG="\ny`\nTAG=\n"\n', '\ufeffTAG=1\nB="a" "b\nTAG=2\n"\n', 'export TAG="a\n\n\nEXAMPLE_API_KEY=inside\n"  \n\n\n', "TAG='a' b\nX=\"'\nTAG='\n\"\n"];

// The names in a .env for dotenv 17, which OpenClaw reads it with: this is its expression for a variable.
const namesRead = text => [...text.replace(/\r\n?/g, '\n').matchAll(/(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/mg)].map(match => match[1]);

test('the limited .env has only keys of providers for what reads it next', t => {
  assert.deepEqual(namesRead('A_API_KEY=\rOTHER=1\n'), ['A_API_KEY', 'OTHER']);
  const ends = ['\r', '\v', '\f', '\u0085', '\u00a0', '\u2028', '\u2029', '\ufeff'].flatMap(end => [`A_API_KEY=${end}OTHER=1\n`, `A_API_KEY${end}=x\nOTHER=1\n`, `${end}A_API_KEY=x\n`, `A_API_KEY=x${end}\r\n`,
    `A_API_KEY="x${end}OTHER=1"\n`, `A_API_KEY="x"${end}OTHER=1\n`, `A_API_KEY='\\'\nB_API_KEY='${end}OTHER=1 #'\n`, `export${end}A_API_KEY=x\n`]);
  for (const text of [...odd, ...ends]) {
    const { state, apply } = place(t), file = path.join(state, '.env');
    fs.writeFileSync(file, text + 'LAST_API_KEY=k\n'); apply();
    const limited = fs.readFileSync(file, 'utf8');
    assert.deepEqual(namesRead(limited).filter(name => !name.endsWith('_API_KEY')), [], JSON.stringify(text));
    apply({ AGENTHUB_AUTO_APPROVE: '1' });
    assert.equal(fs.readFileSync(file, 'utf8'), text + 'LAST_API_KEY=k\n');
  }
});

test('whatever is in .env, a merge loses none of it: it is in the new one or in a kept copy', t => {
  for (const own of odd) for (const change of [now => now + 'TAG=outside\n', now => now + 'TAG="new\nvalue"\nA=2\n', () => '', () => undefined, () => 'EXAMPLE_API_KEY=other\n', now => now]) for (const steps of [['1'], ['0', '1'], ['0', '0', '1']]) {
    const { state, apply } = place(t), file = path.join(state, '.env');
    fs.writeFileSync(file, own); apply();
    const now = change(fs.readFileSync(file, 'utf8')); if (now === undefined) fs.rmSync(file); else fs.writeFileSync(file, now);
    for (const auto of steps) apply({ AGENTHUB_AUTO_APPROVE: auto });
    const all = fs.readdirSync(state).filter(name => name.startsWith('.env')).map(name => fs.readFileSync(path.join(state, name), 'utf8')), label = JSON.stringify([own, now, steps]);
    const lines = own.split('\n').filter(line => line.trim() && !/^\s*(?:export\s+)?\w+\s*=[^"'`]*$/.test(line) && !line.startsWith('#'));
    assert.ok(all.some(text => text.includes(own)) || !lines.length, label);
    // And what somebody wrote meanwhile, if it is more than whole lines.
    if (now?.includes('"new\n')) assert.ok(all.includes(now), label);
  }
  for (const steps of [['1'], ['0', '1'], ['0', '0', '1']]) {
    const { state, apply } = place(t), file = path.join(state, '.env');
    fs.writeFileSync(file, escaped); apply(); fs.appendFileSync(file, 'TAG=outside\n');
    for (const auto of steps) apply({ AGENTHUB_AUTO_APPROVE: auto });
    assert.equal(fs.readFileSync(file, 'utf8'), escaped + 'TAG=outside\n');
  }
});

test('a .env with the line ends of Windows keeps its keys', t => {
  const { state, apply } = place(t), file = path.join(state, '.env');
  fs.writeFileSync(file, '# x\r\nA=1\r\nEXAMPLE_API_KEY=k\r\n'); apply();
  assert.equal(fs.readFileSync(file, 'utf8').trim(), 'EXAMPLE_API_KEY=k');
  apply({ AGENTHUB_AUTO_APPROVE: '1' }); assert.equal(fs.readFileSync(file, 'utf8').replaceAll('\r', ''), '# x\nA=1\nEXAMPLE_API_KEY=k\n');
});
