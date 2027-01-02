'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const runtime = path.join(__dirname, '../..');
const { prepare } = require('../../common/own-git');

function place(t) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'own-git-')), dir = path.join(top, 'repo'), before = { ...process.env };
  t.after(() => { process.env = before; fs.rmSync(top, { recursive: true, force: true }); });
  process.env = { ...before, HOME: top, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '' };
  delete process.env.GIT_CONFIG_GLOBAL;
  const plain = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (at, ...args) => execFileSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'protocol.file.allow=always', ...args], { env: plain, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const put = (name, text) => { const file = path.join(dir, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  fs.mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main'); put('f', 'one\n'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'x');
  return { top, dir, git, put };
}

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

test('the fixed settings win over those of a repository', t => {
  const { dir } = place(t), names = ['core.fsmonitor', 'core.hooksPath', 'diff.external', 'protocol.allow'];
  for (const name of names) execFileSync('git', ['-C', dir, 'config', name, 'other']);
  const values = names.map(name => { const call = prepare(dir, ['config', '--get', name]); return execFileSync('git', call.args, { ...call.options, encoding: 'utf8' }).trim(); });
  assert.deepEqual(values, ['false', '/dev/null', '', 'never']);
});

test('the one call to a server may use its protocol, and nothing else can reach one', () => {
  const values = (...args) => { const { options: { env } } = prepare(...args), all = {}; for (let index = 0; index < Number(env.GIT_CONFIG_COUNT); index++) (all[env[`GIT_CONFIG_KEY_${index}`]] ||= []).push(env[`GIT_CONFIG_VALUE_${index}`]); return all; };
  assert.deepEqual(values(runtime, ['diff'])['protocol.allow'], ['never']);
  assert.deepEqual(['ext', 'file', 'ssh', 'https'].map(name => values(runtime, ['diff'])[`protocol.${name}.allow`]), [['never'], ['never'], ['never'], ['never']]);
  assert.deepEqual(values(runtime, ['fetch'], { settings: { 'credential.helper': 'store --file=x' } })['credential.helper'], ['', 'store --file=x'], 'the empty one removes those of the repository');
  assert.deepEqual(prepare(runtime, ['diff', '--name-only']).args, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--name-only']);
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
