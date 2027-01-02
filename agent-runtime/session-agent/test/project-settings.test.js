'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { apply, bringBack, leaveOut, projectSettingsText, startReport } = require('../../common/project-settings');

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
  assert.deepEqual(leaveOut(path.join(clone, 'sub')), { leftOut: ['.codex/config.toml', 'sub/.codex/config.toml'], present: [] });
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
  leaveOut(clone); leaveOut(clone);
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
  leaveOut(clone);
  assert.deepEqual(seen(), [before[0], true, false, false]);
  bringBack(clone);
  assert.deepEqual(seen(), before);
  assert.equal(git(clone, 'sparse-checkout', 'list'), own);
});

test('a file with local changes or a merge conflict stays in place and is reported', t => {
  const { origin, clone } = repositories(t);
  write(clone, '.codex/config.toml', 'local');
  assert.deepEqual(leaveOut(clone).present, ['.codex/config.toml']);
  assert.equal(fs.readFileSync(path.join(clone, '.codex/config.toml'), 'utf8'), 'local');
  git(clone, 'add', '--sparse', '.codex/config.toml'); git(clone, 'commit', '-qm', 'mine'); assert.deepEqual(leaveOut(clone).present, []);
  write(origin, '.codex/config.toml', 'theirs'); git(origin, 'commit', '-qam', 'theirs');
  git(clone, 'fetch', '-q'); assert.throws(() => git(clone, 'merge', '-q', 'origin/main'));
  assert.deepEqual(leaveOut(clone).present, ['.codex/config.toml']);
  assert.match(fs.readFileSync(path.join(clone, '.codex/config.toml'), 'utf8'), /<<<<<<</);
});

test('the settings of every agent are left out at any depth, except instructions', t => {
  const kept = ['CLAUDE.md', '.claude/CLAUDE.md', '.claude/rules/a.md', '.claude/rules/deep/b.md', 'pkg/CLAUDE.md', 'pkg/.claude/rules/c.md', '.cursor/rules/r.mdc', 'skills/x.md', 'hooks/h.js'];
  const gone = ['.mcp.json', '.claude/settings.json', '.claude/skills/s/SKILL.md', '.claude/new-kind/x', 'pkg/.mcp.json', 'pkg/deep/.claude/settings.json', 'pkg/.claude/agents/a.md', '.codex/rules/x.rules',
    '.cursor/hooks.json', '.cursor/commands/c.md', 'opencode.json', 'pkg/opencode.jsonc', '.opencode/plugin/p.js', 'tui.json', '.agents/skills/s/SKILL.md', '.openclaw/extensions/e/index.js'];
  const { clone } = repositories(t, [...kept, ...gone]);
  assert.deepEqual(leaveOut(clone), { leftOut: [...gone].sort(), present: [] });
  for (const name of kept) assert.ok(has(clone, name), name);
  for (const name of gone) assert.ok(!has(clone, name), name);
  assert.equal(git(clone, 'status', '--short'), '');
});

test('links with these names are left out, links to them too', t => {
  const { origin, clone } = repositories(t, ['CLAUDE.md', 'shared/settings.json', 'shared/mcp.json', 'b/.claude/CLAUDE.md', 'shared/rules/x.md']);
  for (const [target, name] of [['shared', '.claude'], ['shared/mcp.json', '.mcp.json'], ['shared', '.codex'], ['../../shared/rules', 'b/.claude/rules'], ['missing', 'b/.mcp.json']]) fs.symlinkSync(target, path.join(origin, name));
  git(origin, 'add', '-A'); git(origin, 'commit', '-qm', 'links'); git(clone, 'pull', '-q');
  const gone = ['.claude', '.codex', '.mcp.json', 'b/.claude/rules', 'b/.mcp.json'];
  assert.deepEqual(leaveOut(clone).leftOut, gone);
  for (const name of gone) assert.equal(fs.lstatSync(path.join(clone, name), { throwIfNoEntry: false }), undefined, name);
  assert.ok(has(clone, 'b/.claude/CLAUDE.md') && has(clone, 'shared/settings.json'));
  bringBack(clone);
  assert.equal(fs.readlinkSync(path.join(clone, '.claude')), 'shared');
});

test('reset, stash and a new worktree do not bring the files back', t => {
  const { clone } = repositories(t);
  leaveOut(clone);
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
  const start = value => apply({ AGENTHUB_WORKDIR: clone, AGENTHUB_PROJECT_SETTINGS: value }, report);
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
  assert.deepEqual(apply({ AGENTHUB_WORKDIR: workdir, AGENTHUB_PROJECT_SETTINGS: '0' }, path.join(workdir, 'report.json')).leftOut.sort(),
    ['clone/.codex/config.toml', 'clone/sub/.codex/config.toml', 'origin/.codex/config.toml', 'origin/sub/.codex/config.toml']);
});

test('the repository can still be handed to another agent, but not with work in a file left out', async t => {
  const { inspect } = require('../../common/repository-checkpoint');
  const { clone: made } = repositories(t);
  // The check wants a folder with nothing but the session's repositories.
  const clone = path.join(made, '../workspace/clone');
  fs.mkdirSync(path.dirname(clone)); fs.renameSync(made, clone);
  const check = async () => { const all = await inspect(path.dirname(clone), [{ destination: 'clone' }]); return (all.repositories || all)[0]; };
  const problem = async () => (await check()).error;
  const before = await problem();
  leaveOut(clone);
  assert.equal(await problem(), before);
  // Any other file that somebody flagged and removed is still refused.
  git(clone, 'update-index', '--skip-worktree', 'sub/a.txt'); fs.rmSync(path.join(clone, 'sub/a.txt'));
  assert.equal(await problem(), 'repository_index_flags_unsupported');
  git(clone, 'update-index', '--no-skip-worktree', 'sub/a.txt'); git(clone, 'checkout', '-q', '--', 'sub/a.txt');
  write(clone, '.codex/config.toml', 'work');
  const result = await check();
  assert.deepEqual([result.trackedChanges, result.error], [1, 'repository_work_not_saved']);
});

/** One run as the entrypoint does it. */
function startScript(clone, value, extra = {}) {
  const termination = path.join(clone, '../termination');
  fs.rmSync(termination, { force: true });
  const run = require('node:child_process').spawnSync('bash', ['-c', `set -Eeuo pipefail
    trap 'echo overwritten > "$TERMINATION_MESSAGE_PATH"' ERR
    if ! node "$SCRIPT"; then exit 1; fi; echo started`], { encoding: 'utf8', env: { ...env, HOME: path.dirname(clone), AGENTHUB_WORKDIR: clone, AGENTHUB_PROJECT_SETTINGS: value,
    TERMINATION_MESSAGE_PATH: termination, AGENTHUB_PROJECT_SETTINGS_REPORT: path.join(clone, '../report.json'),
    SCRIPT: require.resolve('../../common/project-settings'), ...extra } });
  return { status: run.status, started: /started/.test(run.stdout), reason: fs.existsSync(termination) ? fs.readFileSync(termination, 'utf8') : '' };
}

test('a start that cannot leave the settings out ends with a reason and what to do', t => {
  const { clone } = repositories(t);
  // Git cannot change the index while another process holds this lock.
  write(clone, '.git/index.lock', '');
  const failed = startScript(clone, '0');
  assert.equal(failed.status, 1);
  assert.match(failed.reason, /^The session did not start, .*Start it again, or edit the session and allow .*Reason: fatal: Unable to create '.*index\.lock'/);
  fs.rmSync(path.join(clone, '.git/index.lock'));
  assert.ok(startScript(clone, '0').started);
  // The normal later start changes nothing, so a lock a killed pod left does not stop it.
  write(clone, '.git/index.lock', '');
  assert.ok(startScript(clone, '0').started);
  assert.ok(!has(clone, '.codex') && has(clone, '.git/index.lock'));
  assert.deepEqual([startScript(clone, '1').started, startScript(clone, '1').reason], [true, '']);
});

test('a repository that Git cannot use is a failure, not a folder without one', t => {
  const problems = {
    // The empty one takes back a "*" from /etc/gitconfig, with which Git trusts every owner.
    'another owner': [clone => write(clone, '../.gitconfig', '[safe]\n\tdirectory =\n'), { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' }, /dubious ownership/],
    'damaged configuration': [clone => write(clone, '.git/config', '[broken'), {}, /bad config/],
    'no HEAD': [clone => fs.rmSync(path.join(clone, '.git/HEAD')), {}, /not a git repository/]
  };
  for (const [name, [damage, extra, reason]] of Object.entries(problems)) {
    const { clone } = repositories(t);
    damage(clone);
    for (const workdir of [clone, path.join(clone, 'sub'), path.dirname(clone)]) {
      const result = startScript(clone, '0', { AGENTHUB_WORKDIR: workdir, ...extra });
      assert.equal(result.status, 1, name + ' ' + workdir);
      assert.match(result.reason, reason, name);
      assert.ok(startScript(clone, undefined, { AGENTHUB_WORKDIR: workdir, ...extra }).started, name);
    }
  }
});

test('settings that are not from the repository stay, and the agent is told', t => {
  const { clone } = repositories(t);
  write(clone, '.claude/settings.local.json'); write(clone, '.claude/CLAUDE.md'); write(clone, 'node_modules/p/.claude/x'); write(clone, '.claude/worktrees/w/.claude/y');
  const report = path.join(clone, '../report.json');
  assert.deepEqual(apply({ AGENTHUB_WORKDIR: clone, AGENTHUB_PROJECT_SETTINGS: '0' }, report).own, ['.claude/settings.local.json']);
  assert.match(projectSettingsText(report), /not from the repository, and used: \.claude\/settings\.local\.json\./);
  const empty = path.join(clone, '../empty'); write(empty, '.mcp.json');
  assert.deepEqual(apply({ AGENTHUB_WORKDIR: empty, AGENTHUB_PROJECT_SETTINGS: '0' }, report), { leftOut: [], present: [], own: ['.mcp.json'] });
  assert.deepEqual(apply({ AGENTHUB_WORKDIR: path.join(clone, '../missing'), AGENTHUB_PROJECT_SETTINGS: '0' }, report).own, []);
});

test('a deletion that is not committed survives leaving out and allowing', t => {
  for (const staged of [false, true]) {
    const { clone } = repositories(t, ['AGENTS.md', '.codex/config.toml', '.codex/a[1]*b.toml', '.codex/other.toml']);
    if (staged) { write(clone, '.codex/config.toml', 'b'); git(clone, 'add', '-A'); }
    for (const name of ['.codex/config.toml', '.codex/a[1]*b.toml']) fs.rmSync(path.join(clone, name));
    const status = git(clone, 'status', '--porcelain');
    assert.match(status, staged ? /^MD /m : /^ D /m);
    assert.deepEqual(leaveOut(clone), { leftOut: ['.codex/other.toml'], present: [] });
    assert.equal(git(clone, 'status', '--porcelain'), status);
    leaveOut(clone);
    bringBack(clone);
    assert.equal(git(clone, 'status', '--porcelain'), status);
    assert.ok(!has(clone, '.codex/config.toml') && has(clone, '.codex/other.toml'));
    // Restored by the person: it is a setting of the repository again.
    leaveOut(clone); git(clone, 'checkout', 'HEAD', '--', '.codex/config.toml');
    assert.ok(leaveOut(clone).leftOut.includes('.codex/config.toml') && !has(clone, '.codex/config.toml'));
  }
});

test('leaving out does not widen a repository\'s own selection, and gives it back as it was', t => {
  for (const mode of ['--cone', '--no-cone']) {
    const { clone } = repositories(t, ['README.md', 'src/a', 'src/.claude/CLAUDE.md', 'src/.claude/settings.json', 'others/b', 'others/.claude/CLAUDE.md', 'abc[1]/c', 'abc1/d']);
    git(clone, 'sparse-checkout', 'set', mode, '--skip-checks', ...(mode === '--cone' ? ['src', 'abc[1]'] : ['/src/', '/abc\\[1]/']));
    const own = fs.readFileSync(path.join(clone, '.git/info/sparse-checkout'), 'utf8');
    const seen = () => git(clone, 'ls-files', '-t', '-z').split('\0').filter(line => line.startsWith('H ')).map(line => line.slice(2));
    const before = seen();
    assert.ok(before.includes('abc[1]/c') && !before.includes('others/b'), mode);
    leaveOut(clone); leaveOut(clone);
    assert.deepEqual(seen(), before.filter(name => name !== 'src/.claude/settings.json'), mode);
    bringBack(clone);
    assert.deepEqual(seen(), before, mode);
    assert.equal(fs.readFileSync(path.join(clone, '.git/info/sparse-checkout'), 'utf8'), own, mode);
    for (const name of before) assert.ok(has(clone, name), name);
    assert.equal(git(clone, 'status', '--short'), '');
  }
});

const deletions = {
  ' D': clone => fs.rmSync(path.join(clone, '.codex/config.toml')),
  'MD': clone => { write(clone, '.codex/config.toml', 'b'); git(clone, 'add', '-A'); fs.rmSync(path.join(clone, '.codex/config.toml')); },
  'D ': clone => git(clone, 'rm', '-q', '.codex/config.toml'),
  'AD': clone => { write(clone, '.codex/new.toml'); git(clone, 'add', '-A'); fs.rmSync(path.join(clone, '.codex/new.toml')); }
};
for (const [state, remove] of Object.entries(deletions)) test(`git status stays the same with a deletion in state "${state}"`, t => {
  const { clone } = repositories(t);
  remove(clone);
  const status = git(clone, 'status', '--porcelain');
  assert.ok(status.startsWith(state + ' '), status);
  for (const step of [leaveOut, leaveOut, bringBack, leaveOut]) { step(clone); assert.equal(git(clone, 'status', '--porcelain'), status, step.name); }
  // Work that goes on in the session commits the deletion as the person meant it.
  write(clone, 'sub/a.txt', 'edited'); git(clone, 'add', '-A'); git(clone, 'commit', '-qm', 'mine');
  const files = git(clone, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n');
  assert.equal(files.includes('.codex/config.toml'), state === 'AD'); assert.ok(!files.includes('.codex/new.toml'));
  leaveOut(clone); bringBack(clone);
  assert.equal(git(clone, 'status', '--porcelain'), ''); assert.equal(has(clone, '.codex/config.toml'), state === 'AD');
});

test('a stash with a change in a hidden file loses nothing', t => {
  const { clone } = repositories(t);
  write(clone, '.codex/config.toml', 'mine'); write(clone, 'sub/a.txt', 'mine too');
  git(clone, 'stash', '-q');
  leaveOut(clone); assert.ok(!has(clone, '.codex'));
  git(clone, 'stash', 'pop', '-q');
  assert.equal(fs.readFileSync(path.join(clone, 'sub/a.txt'), 'utf8'), 'mine too');
  assert.equal(fs.readFileSync(path.join(clone, '.codex/config.toml'), 'utf8'), 'mine');
  assert.deepEqual(leaveOut(clone), { leftOut: ['sub/.codex/config.toml'], present: ['.codex/config.toml'] });
  bringBack(clone);
  assert.match(git(clone, 'status', '--porcelain'), /^ M \.codex\/config\.toml$/m);
});

test('the hub always gets an answer when the settings are to be left out', t => {
  const { clone } = repositories(t);
  const env = { AGENTHUB_WORKDIR: clone, AGENTHUB_PROJECT_SETTINGS: '0', AGENTHUB_PROJECT_SETTINGS_REPORT: path.join(clone, '../report.json') };
  apply(env);
  assert.deepEqual(startReport(env), { leftOut: ['.codex/config.toml', 'sub/.codex/config.toml'], present: [], own: [] });
  fs.rmSync(env.AGENTHUB_PROJECT_SETTINGS_REPORT);
  assert.deepEqual(startReport(env), { leftOut: [], present: [], own: [] });
  fs.writeFileSync(env.AGENTHUB_PROJECT_SETTINGS_REPORT, JSON.stringify({ leftOut: [...Array(60).keys()].map(String), own: ['x'.repeat(300), 'a\nb', 7] }));
  const report = startReport(env);
  assert.deepEqual([report.leftOut.length, report.own[0].length, report.own[1]], [50, 200, 'a b']);
  for (const broken of ['', '{', 'null', '{"leftOut":"x"}']) {
    fs.writeFileSync(env.AGENTHUB_PROJECT_SETTINGS_REPORT, broken);
    assert.equal(startReport(env), null, broken);
  }
  fs.rmSync(env.AGENTHUB_PROJECT_SETTINGS_REPORT); fs.mkdirSync(env.AGENTHUB_PROJECT_SETTINGS_REPORT);
  assert.equal(startReport(env), null);
  for (const value of ['1', undefined]) assert.equal(startReport({ ...env, AGENTHUB_PROJECT_SETTINGS: value }), null);
});

test('a saved selection that cannot be read stops the start and is not overwritten', t => {
  const { clone } = repositories(t);
  write(clone, '.git/agenthub-sparse-checkout.json', '{broken');
  assert.throws(() => leaveOut(clone), SyntaxError);
  assert.equal(fs.readFileSync(path.join(clone, '.git/agenthub-sparse-checkout.json'), 'utf8'), '{broken');
  assert.equal(startScript(clone, '0').status, 1);
  assert.ok(startScript(clone, '1').started);
});
