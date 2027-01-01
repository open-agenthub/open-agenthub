'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { apply, bringBack, leaveOut, projectSettingsText } = require('../../common/project-settings');

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
const write = (dir, name, text = name) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
const has = (dir, name) => fs.existsSync(path.join(dir, name));

function repositories(t, names = ['README.md', 'AGENTS.md', '.codex/config.toml', 'sub/.codex/config.toml', 'sub/a.txt', 'other/b.txt']) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'project-settings-'));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const origin = path.join(top, 'origin'), clone = path.join(top, 'clone');
  fs.mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  for (const name of names) write(origin, name);
  git(origin, 'add', '-A'); git(origin, 'commit', '-qm', 'one');
  git(top, 'clone', '-q', origin, clone);
  return { origin, clone };
}

test('the files are not in the folder, and stay away after a pull and a branch switch', t => {
  const { origin, clone } = repositories(t);
  assert.deepEqual(leaveOut(path.join(clone, 'sub'), 'codex'), { leftOut: ['.codex/config.toml', 'sub/.codex/config.toml'], present: [] });
  assert.ok(!has(clone, '.codex') && !has(clone, 'sub/.codex') && has(clone, 'AGENTS.md'));
  write(origin, '.codex/hooks.json'); write(origin, '.codex/config.toml', 'changed'); git(origin, 'add', '-A'); git(origin, 'commit', '-qm', 'two');
  git(origin, 'switch', '-qc', 'side'); write(origin, '.codex/rules/r.rules'); git(origin, 'add', '-A'); git(origin, 'commit', '-qm', 'three');
  git(clone, 'pull', '-q'); assert.ok(!has(clone, '.codex'));
  git(clone, 'fetch', '-q', 'origin', 'side:side'); git(clone, 'switch', '-q', 'side'); assert.ok(!has(clone, '.codex'));
  assert.equal(git(clone, 'status', '--short'), '');
  write(clone, 'new.txt'); git(clone, 'add', '-A'); git(clone, 'commit', '-qm', 'mine');
  assert.equal(git(clone, 'show', 'HEAD:.codex/config.toml'), 'changed');
});

test('allowing them later brings the files back unchanged', t => {
  const { clone } = repositories(t);
  leaveOut(clone, 'codex'); leaveOut(clone, 'codex');
  assert.equal(bringBack(clone), true);
  assert.equal(fs.readFileSync(path.join(clone, '.codex/config.toml'), 'utf8'), '.codex/config.toml');
  assert.equal(git(clone, 'status', '--short'), '');
  assert.equal(bringBack(clone), false);
});

for (const mode of ['--cone', '--no-cone']) test(`a repository with its own sparse-checkout keeps its selection (${mode})`, t => {
  const { clone } = repositories(t);
  git(clone, 'sparse-checkout', 'set', mode, 'sub');
  const own = git(clone, 'sparse-checkout', 'list');
  const seen = () => ['README.md', 'sub/a.txt', 'other/b.txt', 'sub/.codex/config.toml'].map(name => has(clone, name));
  const before = seen();
  leaveOut(clone, 'codex');
  assert.deepEqual(seen(), [before[0], true, false, false]);
  bringBack(clone);
  assert.deepEqual(seen(), before);
  assert.equal(git(clone, 'sparse-checkout', 'list'), own);
});

test('a file with local changes or a merge conflict stays in place and is reported', t => {
  const { origin, clone } = repositories(t);
  write(clone, '.codex/config.toml', 'local');
  assert.deepEqual(leaveOut(clone, 'codex').present, ['.codex/config.toml']);
  assert.equal(fs.readFileSync(path.join(clone, '.codex/config.toml'), 'utf8'), 'local');
  git(clone, 'add', '--sparse', '.codex/config.toml'); git(clone, 'commit', '-qm', 'mine'); assert.deepEqual(leaveOut(clone, 'codex').present, []);
  write(origin, '.codex/config.toml', 'theirs'); git(origin, 'commit', '-qam', 'theirs');
  git(clone, 'fetch', '-q'); assert.throws(() => git(clone, 'merge', '-q', 'origin/main'));
  assert.deepEqual(leaveOut(clone, 'codex').present, ['.codex/config.toml']);
  assert.match(fs.readFileSync(path.join(clone, '.codex/config.toml'), 'utf8'), /<<<<<<</);
});

test('Claude Code: everything in .claude is left out at any depth, except instructions', t => {
  const kept = ['CLAUDE.md', '.claude/CLAUDE.md', '.claude/rules/a.md', '.claude/rules/deep/b.md', 'pkg/CLAUDE.md', 'pkg/.claude/rules/c.md', 'skills/x.md'];
  const gone = ['.mcp.json', '.claude/settings.json', '.claude/skills/s/SKILL.md', '.claude/new-kind/x', 'pkg/.mcp.json', 'pkg/deep/.claude/settings.json', 'pkg/.claude/agents/a.md'];
  const { clone } = repositories(t, [...kept, ...gone]);
  assert.deepEqual(leaveOut(clone, 'claude'), { leftOut: [...gone].sort(), present: [] });
  for (const name of kept) assert.ok(has(clone, name), name);
  for (const name of gone) assert.ok(!has(clone, name), name);
  assert.equal(git(clone, 'status', '--short'), '');
});

test('links with these names are left out, links to them too', t => {
  const { origin, clone } = repositories(t, ['CLAUDE.md', 'shared/settings.json', 'shared/mcp.json', 'b/.claude/CLAUDE.md', 'shared/rules/x.md']);
  for (const [target, name] of [['shared', '.claude'], ['shared/mcp.json', '.mcp.json'], ['shared', '.codex'], ['../../shared/rules', 'b/.claude/rules'], ['missing', 'b/.mcp.json']]) fs.symlinkSync(target, path.join(origin, name));
  git(origin, 'add', '-A'); git(origin, 'commit', '-qm', 'links'); git(clone, 'pull', '-q');
  const gone = ['.claude', '.mcp.json', 'b/.claude/rules', 'b/.mcp.json'];
  assert.deepEqual(leaveOut(clone, 'claude').leftOut, gone);
  for (const name of gone) assert.equal(fs.lstatSync(path.join(clone, name), { throwIfNoEntry: false }), undefined, name);
  assert.ok(has(clone, 'b/.claude/CLAUDE.md') && has(clone, 'shared/settings.json'));
  bringBack(clone);
  assert.equal(fs.readlinkSync(path.join(clone, '.claude')), 'shared');
  assert.deepEqual(leaveOut(clone, 'codex').leftOut, ['.codex']);
});

test('reset, stash and a new worktree do not bring the files back', t => {
  const { clone } = repositories(t);
  leaveOut(clone, 'codex');
  write(clone, 'sub/a.txt', 'changed'); git(clone, 'stash', '-q'); git(clone, 'reset', '-q', '--hard', 'HEAD'); git(clone, 'stash', 'pop', '-q');
  assert.ok(!has(clone, '.codex') && !has(clone, 'sub/.codex'));
  git(clone, 'worktree', 'add', '-q', '../tree', '-b', 'tree');
  const tree = path.join(clone, '../tree');
  assert.ok(has(tree, 'AGENTS.md') && !has(tree, '.codex') && !has(tree, 'sub/.codex'));
  assert.equal(git(tree, 'status', '--short'), '');
});

test('a start leaves the settings out only when it is told to, and a later one brings them back', t => {
  const { clone } = repositories(t);
  const report = path.join(clone, '../report.json');
  const start = value => apply('codex', { AGENTHUB_WORKDIR: clone, AGENTHUB_PROJECT_SETTINGS: value }, report);
  start(undefined);
  assert.ok(has(clone, '.codex/config.toml') && !fs.existsSync(report));
  assert.equal(projectSettingsText(report), '');
  start('0');
  assert.ok(!has(clone, '.codex'));
  assert.match(projectSettingsText(report), /left out .*: \.codex\/config\.toml, sub\/\.codex\/config\.toml\. They are in Git/);
  start('1');
  assert.ok(has(clone, '.codex/config.toml') && !fs.existsSync(report));
});

test('a session with several repositories leaves the settings of each out', t => {
  const { clone } = repositories(t);
  const workdir = path.dirname(clone);
  assert.deepEqual(apply('codex', { AGENTHUB_WORKDIR: workdir, AGENTHUB_PROJECT_SETTINGS: '0' }, path.join(workdir, 'report.json')).leftOut.sort(),
    ['clone/.codex/config.toml', 'clone/sub/.codex/config.toml', 'origin/.codex/config.toml', 'origin/sub/.codex/config.toml']);
});
