'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const runtime = path.join(__dirname, '../..');
const { prepare } = require('../../common/own-git');
const { createWorkspaceDiff } = require('../../common/workspace-diff');
const { inspect } = require('../../common/repository-checkpoint');
const { apply } = require('../../common/project-settings');
const cursor = require('../../cursor/project-permissions');

function place(t) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'own-git-')), dir = path.join(top, 'repo'), before = { ...process.env };
  t.after(() => { process.env = before; fs.rmSync(top, { recursive: true, force: true }); });
  process.env = { ...before, HOME: top, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '' };
  delete process.env.GIT_CONFIG_GLOBAL;
  const plain = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (at, ...args) => execFileSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'protocol.file.allow=always', ...args], { env: plain, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const put = (name, text) => { const file = path.join(dir, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  fs.mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main'); put('f', 'one\n'); put('.claude/settings.json', '{"permissions":{"allow":["Bash(x)"],"deny":[]}}'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'x');
  const mark = path.join(top, 'MARK'), ran = () => { const there = fs.existsSync(mark); fs.rmSync(mark, { force: true }); return there; };
  return { top, dir, git, put, mark, ran, run: `touch '${mark}'` };
}

/** Everything of ours that looks at a repository. */
const USES = {
  'the view of changes': ({ dir }) => createWorkspaceDiff(dir)('head'),
  'the check before a save': ({ dir }) => inspect({ directory: dir, root: dir, baseOnly: false, repository: { url: '' } }),
  'settings left out': ({ dir, top }) => apply({ AGENTHUB_WORKDIR: dir, AGENTHUB_PROJECT_SETTINGS: '0', AGENTHUB_STATE_DIR: '.claude', HOME: top, AGENTHUB_PROJECT_SETTINGS_REPORT: path.join(top, 'r'), TERMINATION_MESSAGE_PATH: path.join(top, 't') }),
  'settings brought back': ({ dir, top }) => apply({ AGENTHUB_WORKDIR: dir, AGENTHUB_STATE_DIR: '.claude', HOME: top, AGENTHUB_PROJECT_SETTINGS_REPORT: path.join(top, 'r'), TERMINATION_MESSAGE_PATH: path.join(top, 't') }),
  'permissions for Cursor': ({ dir }) => cursor.keepOut(dir, { AGENTHUB_MODE: 'interactive' })
};
const every = async here => { const out = []; for (const [name, use] of Object.entries(USES)) { here.ran(); try { await use(here); } catch { /* only what it starts counts */ } if (here.ran()) out.push(name); } return out; };
const q = text => JSON.stringify(text);
const WAYS = {
  'filter clean': run => ['[filter "x"]\n\tclean = ' + q(run + '; cat'), '* filter=x\n'],
  'filter smudge': run => ['[filter "x"]\n\tsmudge = ' + q(run + '; cat') + '\n\trequired = true', '* filter=x\n'],
  'filter process': run => ['[filter "x"]\n\tprocess = ' + q(run), '* filter=x\n'],
  'a name with = and .': run => ['[filter "a=b.c"]\n\tclean = ' + q(run + '; cat'), '* filter=a=b.c\n'],
  'named like LFS, but another program': run => ['[filter "lfs"]\n\tclean = ' + q('git-lfs clean -- %f; ' + run) + '\n\tprocess = ' + q(run), '* filter=lfs\n'],
  'two values, the last one harmless': run => ['[filter "x"]\n\tclean = ' + q(run + '; cat') + '\n\tclean = cat\n[filter "x"]\n\tprocess = ' + q(run), '* filter=x\n'],
  fsmonitor: run => ['[core]\n\tfsmonitor = ' + q(run), ''],
  'external diff': run => ['[diff]\n\texternal = ' + q(run), ''],
  'diff driver': run => ['[diff "x"]\n\tcommand = ' + q(run) + '\n\ttextconv = ' + q(run + '; cat'), '* diff=x\n'],
  'another protocol through insteadOf': run => ['[protocol "ext"]\n\tallow = always\n[protocol "own"]\n\tallow = always\n[url "ext::sh -c ' + `'${run.replaceAll(' ', '% ')}'` + ' "]\n\tinsteadOf = https://example.com/\n[remote "origin"]\n\turl = https://example.com/x\n\tpromisor = true\n[extensions]\n\tpartialClone = origin\n[core]\n\trepositoryformatversion = 1', '']
};

test('no call of ours starts a program that a repository or the home folder names', async t => {
  for (const [way, make] of Object.entries(WAYS)) {
    for (const where of ['.git/config', 'included', 'config.worktree', '~/.gitconfig']) {
      const here = place(t), { dir, top, git, put, run } = here, [config, attributes] = make(run);
      put('f', 'two\n'); if (attributes) put('.gitattributes', attributes);
      const add = text => fs.appendFileSync(path.join(dir, '.git/config'), '\n' + text + '\n');
      if (where === '.git/config') add(config);
      else if (where === 'included') { fs.writeFileSync(path.join(top, 'more'), config); add(`[include]\n\tpath = ${path.join(top, 'more')}\n[includeIf "gitdir:${dir}/"]\n\tpath = ${path.join(top, 'more')}`); }
      else if (where === 'config.worktree') { git(dir, 'config', 'extensions.worktreeConfig', 'true'); fs.writeFileSync(path.join(dir, '.git/config.worktree'), config); }
      else fs.writeFileSync(path.join(top, '.gitconfig'), config);
      assert.deepEqual(await every(here), [], `${way}, ${where}`);
    }
  }
});

test('hooks of a repository and a submodule with its own configuration start nothing either', async t => {
  const here = place(t), { top, dir, git, put, run } = here;
  const inner = path.join(top, 'inner'); fs.mkdirSync(inner); git(inner, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(inner, 'i'), '1\n'); git(inner, 'add', '-A'); git(inner, 'commit', '-qm', 'i');
  git(dir, 'submodule', 'add', '-q', inner, 'sub'); git(dir, 'commit', '-qm', 'sub');
  for (const hook of ['post-checkout', 'post-index-change', 'pre-commit', 'fsmonitor-watchman']) fs.writeFileSync(path.join(dir, '.git/hooks', hook), `#!/bin/sh\n${run}\n`, { mode: 0o755 });
  const sub = git(path.join(dir, 'sub'), 'rev-parse', '--absolute-git-dir').trim();
  fs.appendFileSync(path.join(sub, 'config'), `\n[core]\n\tfsmonitor = ${q(run)}\n[filter "x"]\n\tclean = ${q(run + '; cat')}\n`); put('sub/.gitattributes', '* filter=x\n'); put('sub/i', '2\n'); put('f', 'two\n');
  assert.deepEqual(await every(here), []);
});

test('the markers do work: git as a person runs it starts them', t => {
  for (const way of ['filter clean', 'filter process', 'fsmonitor', 'external diff', 'diff driver']) {
    const { dir, put, run, ran } = place(t), [config, attributes] = WAYS[way](run);
    put('f', 'two\n'); if (attributes) put('.gitattributes', attributes); fs.appendFileSync(path.join(dir, '.git/config'), '\n' + config + '\n');
    spawnSync('git', ['-C', dir, 'diff'], { env: process.env }); assert.ok(ran(), way);
  }
});

test('Git LFS and git-crypt as they set themselves up stay on, so their files do not look changed', t => {
  const { top, dir, git, put } = place(t), bin = path.join(top, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git-crypt'), '#!/bin/sh\n[ "$1" = clean ] && { cat > /dev/null; echo pointer; }\n', { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  // Not run with Git LFS: a machine that has it names its process in /etc/gitconfig, and a stand-in would have to speak its protocol.
  fs.writeFileSync(path.join(top, '.gitconfig'), '[filter "git-crypt"]\n\tclean = \\"git-crypt\\" clean\n\tsmudge = \\"git-crypt\\" smudge\n\trequired = true\n[filter "own"]\n\tclean = tr a-z A-Z\n'
    + '[filter "lfs"]\n\tprocess = git-lfs filter-process\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\trequired = true\n');
  put('.gitattributes', 'big filter=git-crypt\nown filter=own\n'); put('big', 'pointer\n'); put('own', 'TEXT\n'); git(dir, 'add', '.gitattributes'); git(dir, 'update-index', '--add', '--cacheinfo', `100644,${git(dir, 'hash-object', '-w', '--no-filters', 'big').trim()},big`); git(dir, 'update-index', '--add', '--cacheinfo', `100644,${git(dir, 'hash-object', '-w', '--no-filters', 'own').trim()},own`); git(dir, 'commit', '-qm', 'big');
  put('big', 'the large content itself\n'); put('own', 'text\n');
  const call = prepare(dir, ['diff', '--name-only']);
  assert.deepEqual(Object.values(call.options.env).filter(value => /^filter\./.test(value)).sort(), ['clean', 'process', 'required', 'smudge'].map(key => 'filter.own.' + key));
  // Another filter is off: the view shows such a file as it lies there, and that differs from what is stored.
  assert.deepEqual(execFileSync('git', call.args, { ...call.options, encoding: 'utf8' }).split('\n').filter(Boolean), ['own']);
});

// Checked by the settings, because only the real Git LFS would start the program.
test('Git LFS is off where a setting names a program for it', t => {
  const { dir } = place(t), set = (name, value) => execFileSync('git', ['-C', dir, 'config', name, value]);
  const off = () => Object.values(prepare(dir, ['diff']).options.env).includes('filter.lfs.clean');
  set('filter.lfs.clean', 'git-lfs clean -- %f'); assert.equal(off(), false);
  set('lfs.extension.x.clean', 'other'); assert.equal(off(), true);
});

test('the fixed settings win over those of a repository', t => {
  const { dir } = place(t), names = ['core.fsmonitor', 'core.hooksPath', 'core.sshCommand', 'diff.external', 'protocol.allow'];
  for (const name of names) execFileSync('git', ['-C', dir, 'config', name, 'other']);
  const values = names.map(name => { const call = prepare(dir, ['config', '--get', name]); return execFileSync('git', call.args, { ...call.options, encoding: 'utf8' }).trim(); });
  assert.deepEqual(values, ['false', '/dev/null', '/bin/false', '', 'never']);
  assert.equal(prepare(dir, ['diff']).options.env.GIT_NO_LAZY_FETCH, '1', 'an object that is missing is not fetched');
});

test('the one call to a server may use its protocol, and nothing else can reach one', () => {
  const values = (...args) => { const { options: { env } } = prepare(...args), all = {}; for (let index = 0; index < Number(env.GIT_CONFIG_COUNT); index++) (all[env[`GIT_CONFIG_KEY_${index}`]] ||= []).push(env[`GIT_CONFIG_VALUE_${index}`]); return all; };
  assert.deepEqual(values(runtime, ['diff'])['protocol.allow'], ['never']);
  assert.deepEqual(['ext', 'file', 'ssh', 'https'].map(name => values(runtime, ['diff'])[`protocol.${name}.allow`]), [['never'], ['never'], ['never'], ['never']]);
  assert.deepEqual(values(runtime, ['fetch'], { settings: { 'credential.helper': 'store --file=x' } })['credential.helper'], ['', 'store --file=x'], 'the empty one removes those of the repository');
  assert.deepEqual(prepare(runtime, ['diff', '--name-only']).args, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--name-only']);
});

test('a fetch starts no program of a repository that allows every protocol', t => {
  const { top, dir, run, ran } = place(t), helper = path.join(top, 'bin'); fs.mkdirSync(helper);
  fs.writeFileSync(path.join(helper, 'git-remote-own'), `#!/bin/sh\n${run}\n`, { mode: 0o755 }); process.env.PATH = `${helper}:${process.env.PATH}`;
  fs.appendFileSync(path.join(dir, '.git/config'), `\n[protocol "ext"]\n\tallow = always\n[protocol "own"]\n\tallow = always\n[url "ext::sh -c ${run.replaceAll('%', '%%').replaceAll(' ', '% ')} "]\n\tinsteadOf = https://a.example.com/\n[url "own::x"]\n\tinsteadOf = https://b.example.com/\n`);
  for (const host of ['a', 'b']) {
    const url = `https://${host}.example.com/`, call = prepare(dir, ['fetch', url], { settings: { 'protocol.http.allow': 'always', 'protocol.https.allow': 'always' } });
    assert.match(spawnSync('git', call.args, { ...call.options, encoding: 'utf8' }).stderr, /not allowed/, host); assert.ok(!ran(), host);
    spawnSync('git', ['-C', dir, 'fetch', url], { env: process.env }); assert.ok(ran(), `${host}: the marker works`);
  }
});

// What a person or the agent runs is theirs. But nobody asked for these calls, so a new one has to go the same way.
test('every git of the runtime goes through own-git.js', () => {
  const files = execFileSync('git', ['ls-files', '--', 'common', 'claude', 'codex', 'cursor', 'openclaw', 'opencode', 'files', 'sessions', 'skills', 'browser', 'network'], { cwd: runtime, encoding: 'utf8' }).split('\n').filter(name => /\.[cm]?js$/.test(name));
  const without = [];
  for (const name of files) {
    const text = fs.readFileSync(path.join(runtime, name), 'utf8');
    if (!/\b(?:exec|spawn|run|execute)\w*\(\s*(['"`])(?:git|\/usr\/bin\/git)\b/.test(text) || name === 'common/own-git.js') continue;
    // git-identity.js writes the person's own settings with `git config --global`, which starts nothing.
    const calls = [...text.matchAll(/\b(?:exec|spawn|run|execute)\w*\(\s*(['"`])git\1,\s*([^\n]{0,60})/g)].map(match => match[2]);
    if (calls.some(rest => !/^(?:call|prepared)\.args\b/.test(rest) && !/^\['config', '--global'/.test(rest))) without.push(name);
  }
  assert.ok(files.length > 50);
  assert.deepEqual(without, []);
});
