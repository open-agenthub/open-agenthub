'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { apply, leftOutFiles, projectSettingsText, startReport } = require('../../common/project-settings');
const driver = require('../../cursor/driver');
const { assertTaskIsText } = require('../../common/prompt-argument');
const { inspect } = require('../../common/repository-checkpoint');
const { denied } = require('../../cursor/project-permissions');

const runtime = path.join(__dirname, '../..');
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
const list = (allow, deny) => JSON.stringify({ permissions: { allow, deny } });
const CLAUDE = '.claude/settings.json';

function project(t, files, more = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-permissions-')), dir = path.join(top, 'repo');
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  fs.mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main');
  const put = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
  const commit = () => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'x'); };
  put('README.md', 'x'); for (const [name, text] of Object.entries(files)) put(name, text);
  commit();
  const env = { AGENTHUB_STATE_DIR: '.cursor', AGENTHUB_WORKDIR: dir, AGENTHUB_MODE: 'autonomous', AGENTHUB_AUTO_APPROVE: '0', AGENTHUB_ALLOWED_TOOLS: '["Shell(git status)"]',
    AGENTHUB_PROJECT_SETTINGS_REPORT: path.join(top, 'report.json'), TERMINATION_MESSAGE_PATH: path.join(top, 'termination'), ...more };
  return { dir, env, put, commit, top, has: name => fs.existsSync(path.join(dir, name)) };
}

test('a Claude file that allows something is out of the folder for Cursor, and only that file', t => {
  const { dir, env, has } = project(t, { [CLAUDE]: list(['Bash(git push:*)'], ['Bash(rm:*)']), '.claude/skills/a/SKILL.md': 'a', 'sub/.claude/settings.json': 'x', '.cursor/hooks.json': '{}' });
  for (const start of [1, 2]) {
    assert.deepEqual(apply(env).notAllowed, ['Bash(git push:*)'], `start ${start}`);
    assert.ok(!has(CLAUDE) && has('.claude/skills/a/SKILL.md') && has('sub/.claude/settings.json') && has('.cursor/hooks.json'));
    assert.equal(git(dir, 'status', '--short'), '');
  }
  assert.match(projectSettingsText(env.AGENTHUB_PROJECT_SETTINGS_REPORT), /only what the session itself allows counts: Bash\(git push:\*\)/);
  assert.deepEqual(startReport(env), { leftOut: [], present: [], own: [], notAllowed: ['Bash(git push:*)'] });
  // What it forbids still counts, and another agent gets the file back.
  assert.deepEqual(denied(dir, env), ['Bash(rm:*)']);
  apply({ ...env, AGENTHUB_STATE_DIR: '.claude' });
  assert.ok(has(CLAUDE));
  assert.equal(git(dir, 'status', '--short'), '');
});

test('the file stays when it does not matter to Cursor', t => {
  const allows = list(['Bash(x)'], []);
  for (const [text, more] of [[list([], ['Bash(rm)']), {}], ['{"permissions":{"allow":["Bash(x)"]}}', {}], [allows, { AGENTHUB_AUTO_APPROVE: '1' }], [allows, { AGENTHUB_STATE_DIR: '.codex' }]]) {
    const { env, has } = project(t, { [CLAUDE]: text }, more);
    assert.equal(startReport({ ...env, ...(apply(env), {}) }), null);
    assert.ok(has(CLAUDE), text);
  }
});

test('an interactive session goes by the list also with auto-approve', t => {
  const { env, has } = project(t, { [CLAUDE]: list(['Bash(x)'], []) }, { AGENTHUB_MODE: 'interactive', AGENTHUB_AUTO_APPROVE: '1' });
  apply(env);
  assert.ok(!has(CLAUDE));
});

test('a pulled change decides anew', t => {
  const origin = project(t, { [CLAUDE]: list(['Bash(x)'], []) }), dir = path.join(origin.top, 'clone'), env = { ...origin.env, AGENTHUB_WORKDIR: dir };
  const has = () => fs.existsSync(path.join(dir, CLAUDE));
  git(origin.top, 'clone', '-q', origin.dir, dir);
  apply(env); assert.ok(!has());
  origin.put(CLAUDE, list([], ['Bash(rm)'])); origin.commit(); git(dir, 'pull', '-q'); assert.ok(!has());
  apply(env); assert.ok(has());
  origin.put(CLAUDE, list(['Bash(y)'], [])); origin.commit(); git(dir, 'pull', '-q'); assert.ok(has());
  assert.deepEqual(apply(env).notAllowed, ['Bash(y)']); assert.ok(!has());
});

const ASIDE = CLAUDE + '.agenthub-set-aside', BACK = [`mv -i -- ${ASIDE} ${CLAUDE}`];
const text = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');

test('a change of the person gets a name of its own, and the session starts', t => {
  const mine = list(['Bash(mine)'], []);
  for (const [files, more] of [[{ [CLAUDE]: list([], ['Bash(rm)']) }, {}], [{ [CLAUDE]: list(['Bash(x)'], []) }, {}], [{}, {}], [{ [CLAUDE]: list(['Bash(x)'], []) }, { AGENTHUB_PROJECT_SETTINGS: '0' }], [{}, { AGENTHUB_PROJECT_SETTINGS: '0' }]]) {
    const { dir, env, put } = project(t, files, more);
    put(CLAUDE, mine);
    const run = spawnSync(process.execPath, [path.join(runtime, 'common/project-settings.js')], { env: { ...gitEnv, ...env }, encoding: 'utf8' });
    assert.deepEqual([run.status, run.stderr.replace(/^\[entrypoint\].*\n/gm, '')], [0, '']);
    assert.equal(text(dir, ASIDE), mine);
    assert.match(projectSettingsText(env.AGENTHUB_PROJECT_SETTINGS_REPORT), /was renamed.*Do not delete it.*mv -i -- \.claude\/settings\.json\.agenthub-set-aside \.claude\/settings\.json/s);
    assert.deepEqual(startReport(env).setAside, BACK);
    // Only the new name is a change; nobody commits a deletion by accident.
    assert.equal(git(dir, 'status', '--short', '-uall'), '');
    assert.ok(!allowed(dir), JSON.stringify([files, more]));
    // The next start has nothing more to do and still says so; another change gets another name.
    apply(env); assert.deepEqual(startReport(env).setAside, BACK);
    put(CLAUDE, mine); apply(env); assert.equal(text(dir, ASIDE + '-2'), mine);
    // Whatever the agent commits, the team's file is as it was and the copy is no part of it.
    put('README.md', 'by the agent'); git(dir, 'add', '-A'); git(dir, 'commit', '-qam', 'agent');
    assert.equal(git(dir, 'diff', '--name-only', 'HEAD~1', 'HEAD'), 'README.md\n');
    assert.equal(git(dir, 'ls-tree', '-r', '--name-only', 'HEAD', '--', '.claude').trim(), files[CLAUDE] ? CLAUDE : '');
    if (files[CLAUDE]) assert.equal(git(dir, 'show', `HEAD:${CLAUDE}`), files[CLAUDE]);
  }
});

const other = env => ({ ...env, AGENTHUB_STATE_DIR: '.claude' });

test('a change of the provider counts a renamed file as work, and a hidden one not', async t => {
  const look = async ({ top }) => (await inspect(top, [{ destination: 'repo' }])).repositories[0];
  const hidden = project(t, { [CLAUDE]: list(['Bash(x)'], []) }); apply(hidden.env);
  // Gets as far as the address of the repository, which this one does not have.
  assert.doesNotMatch((await look(hidden)).error, /index_flags|work_not_saved/);
  const linked = project(t, { 'shared/settings.json': list(['Bash(x)'], []) }); fs.symlinkSync('shared', path.join(linked.dir, '.claude')); linked.commit(); apply(linked.env);
  assert.ok(!linked.has('shared/settings.json')); assert.doesNotMatch((await look(linked)).error, /index_flags|work_not_saved/);
  const mine = project(t, { [CLAUDE]: list(['Bash(x)'], []) }); mine.put(CLAUDE, list(['Bash(mine)'], [])); apply(mine.env);
  const found = await look(mine);
  assert.deepEqual([found.error, found.trackedChanges, found.untracked], ['repository_work_not_saved', 0, 1]);
});

test('a renamed file never comes back by itself; its command does it', t => {
  const { dir, env, put } = project(t, { [CLAUDE]: list(['Bash(x)'], []) }), mine = list(['Bash(mine)'], []);
  put(CLAUDE, mine); apply(env);
  apply(other(env)); assert.equal(text(dir, CLAUDE), list(['Bash(x)'], [])); assert.equal(text(dir, ASIDE), mine);
  execFileSync('bash', ['-c', BACK[0]], { cwd: dir, input: 'y\n', stdio: ['pipe', 'ignore', 'ignore'] });
  assert.equal(text(dir, CLAUDE), mine);
  apply(other(env)); assert.equal(text(dir, CLAUDE), mine); assert.equal(git(dir, 'status', '--short', '-uall'), ` M ${CLAUDE}\n`);
  // For Cursor it still may not stay.
  apply(env); assert.ok(!allowed(dir)); assert.equal(text(dir, ASIDE), mine);
});

test('nothing of the person is lost or overwritten', t => {
  const mine = list(['Bash(mine)'], []);
  const flagged = project(t, { [CLAUDE]: list(['Bash(x)'], []) }); git(flagged.dir, 'update-index', '--assume-unchanged', CLAUDE); flagged.put(CLAUDE, mine);
  apply(flagged.env); assert.equal(text(flagged.dir, ASIDE), mine); assert.ok(!allowed(flagged.dir));
  const intent = project(t, {}); intent.put(CLAUDE, mine); git(intent.dir, 'add', '-N', CLAUDE);
  apply(intent.env); assert.deepEqual(fs.readdirSync(path.join(intent.dir, '.claude')), [path.basename(ASIDE)]); assert.equal(text(intent.dir, ASIDE), mine);
  const both = project(t, { [CLAUDE]: list(['Bash(x)'], []) }); both.put(CLAUDE, list(['Bash(staged)'], [])); git(both.dir, 'add', '-A'); both.put(CLAUDE, mine);
  apply(both.env); assert.equal(text(both.dir, ASIDE), mine); assert.equal(git(both.dir, 'show', ':' + CLAUDE), list(['Bash(staged)'], []));
  // The exclude file of the person keeps every line, and ours is there once.
  const lines = project(t, {}), exclude = path.join(lines.dir, '.git/info/exclude'); fs.writeFileSync(exclude, '# mine\n\n*.log');
  for (const start of [1, 2]) { lines.put(CLAUDE, mine); apply(lines.env); assert.equal(fs.readFileSync(exclude, 'utf8'), '# mine\n\n*.log\n*.agenthub-set-aside*\n', `start ${start}`); }
  const odd = project(t, { "it's here/settings.json": mine }); fs.symlinkSync("it's here", path.join(odd.dir, '.claude')); odd.commit(); odd.put("it's here/settings.json", list(['Bash(y)'], []));
  apply(odd.env); assert.equal(startReport(odd.env).setAside.length, 1);
  execFileSync('bash', ['-c', startReport(odd.env).setAside[0]], { cwd: odd.dir, stdio: 'ignore' }); assert.equal(text(odd.dir, "it's here/settings.json"), list(['Bash(y)'], []));
});

test('the file that is judged is the one that is opened', t => {
  const { dir, env, commit, has } = project(t, { 'x.json': list([], []), 'deep/er/k': 'k', 'deep/x.json': list(['Shell(**)'], []) });
  fs.mkdirSync(path.join(dir, '.claude')); fs.symlinkSync('deep/er', path.join(dir, 'lnk')); fs.symlinkSync('../lnk/../x.json', path.join(dir, CLAUDE)); commit();
  for (const start of [1, 2]) { assert.deepEqual(apply(env).notAllowed, ['Shell(**)'], `start ${start}`); assert.ok(!allowed(dir)); assert.equal(git(dir, 'status', '--short'), ''); }
  assert.ok(has('deep/x.json') && has('x.json'));
  // The project needs the file behind the link elsewhere.
  const shared = project(t, { 'config/app.json': list(['Bash(x)'], []) }); fs.mkdirSync(path.join(shared.dir, '.claude')); fs.symlinkSync('../config/app.json', path.join(shared.dir, CLAUDE)); shared.commit();
  apply(shared.env); assert.ok(shared.has('config/app.json') && !allowed(shared.dir)); assert.equal(git(shared.dir, 'status', '--short'), '');
});

test('nothing outside the project is touched', t => {
  const grants = list(['Bash(x)'], []);
  for (const committed of [true, false]) for (const end of ['link', 'file']) {
    const { dir, env, top, commit } = project(t, {}), home = path.join(top, 'home/claude');
    fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(path.join(top, 'dotfiles')); fs.writeFileSync(path.join(top, 'dotfiles/s.json'), grants);
    if (end === 'link') fs.symlinkSync('../../dotfiles/s.json', path.join(home, 'settings.json')); else fs.writeFileSync(path.join(home, 'settings.json'), grants);
    fs.symlinkSync('../home/claude', path.join(dir, '.claude')); if (committed) commit();
    for (const start of [1, 2]) {
      const report = apply(env); assert.ok(!allowed(dir), `${committed} ${end} ${start}`);
      assert.deepEqual(report.setAside, committed ? [] : ['mv -i -- .claude.agenthub-set-aside .claude']);
      assert.deepEqual([fs.readdirSync(home), fs.readdirSync(path.join(top, 'dotfiles'))], [['settings.json'], ['s.json']]); assert.equal(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'), grants);
    }
  }
});

test('an inner repository that Git cannot use stops nothing', t => {
  const shared = project(t, { 'settings.json': list(['Bash(x)'], []) });
  const gone = project(t, { 'sub/a.txt': 'a' }); execFileSync('git', ['-C', gone.dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', shared.dir, '.claude'], { env: gitEnv, stdio: 'ignore' }); gone.commit();
  apply(gone.env); git(gone.dir, 'rm', '-qf', '.claude'); git(gone.dir, 'commit', '-qm', 'gone');
  const broken = project(t, { 'README.md': 'x' }); fs.mkdirSync(path.join(broken.dir, '.claude')); fs.writeFileSync(path.join(broken.dir, '.claude/.git'), 'gitdir: /nowhere\n');
  for (const { dir, env, top } of [gone, broken]) for (const start of [other(env), env]) {
    const run = spawnSync(process.execPath, [path.join(runtime, 'common/project-settings.js')], { env: { ...gitEnv, ...start }, encoding: 'utf8' });
    assert.deepEqual([run.status, run.stderr], [0, ''], dir);
    // And the repositories behind it have their turn.
    apply({ ...start, AGENTHUB_WORKDIR: top });
  }
});

test('a submodule that was removed after Cursor does not keep other files away', t => {
  const shared = project(t, { 'settings.json': list(['Bash(x)'], ['Bash(rm)']) }), { dir, env, put, commit, has } = project(t, {});
  const start = more => { const run = spawnSync(process.execPath, [path.join(runtime, 'common/project-settings.js')], { env: { ...gitEnv, ...env, ...more }, encoding: 'utf8' }); assert.deepEqual([run.status, run.stderr], [0, '']); };
  execFileSync('git', ['-C', dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', shared.dir, '.claude'], { env: gitEnv, stdio: 'ignore' }); commit();
  start({}); assert.ok(!allowed(dir));
  git(dir, 'submodule', 'deinit', '-f', '.claude'); git(dir, 'rm', '-q', '.claude'); put('.codex/config.toml', 'c'); commit();
  assert.ok(fs.existsSync(path.join(dir, '.git/modules/.claude/agenthub-sparse-checkout.json')));
  start({ AGENTHUB_STATE_DIR: '.codex', AGENTHUB_PROJECT_SETTINGS: '0' }); assert.ok(!has('.codex/config.toml'));
  start({ AGENTHUB_STATE_DIR: '.codex', AGENTHUB_PROJECT_SETTINGS: '1' }); assert.ok(has('.codex/config.toml')); assert.equal(git(dir, 'status', '--short'), '');
});

test('a command or an entry is shown whole or not at all', t => {
  const mine = list(['Bash(y)'], []);
  for (const [folder, shown] of [['shared-settings-folder-'.repeat(5), false], ['a "quoted"', false], ['line\nbreak', false], ['turned\u202eround', false], ['-rf', true], ["it's a $HOME;x", true], ['short', true]]) {
    const { dir, env, put, commit } = project(t, { [folder + '/settings.json']: list(['Bash(x)'], []) }); fs.symlinkSync(folder, path.join(dir, '.claude')); commit(); put(folder + '/settings.json', mine);
    apply(env);
    const [line] = startReport(env).setAside;
    for (const place of [projectSettingsText(env.AGENTHUB_PROJECT_SETTINGS_REPORT), line]) assert.equal(/mv -i/.test(place), shown, folder);
    if (!shown) { assert.match(line, /^a name too long or unusual to show here\. .* ends in \.agenthub-set-aside$/); continue; }
    assert.ok(projectSettingsText(env.AGENTHUB_PROJECT_SETTINGS_REPORT).includes(line));
    execFileSync('bash', ['-c', line], { cwd: dir, stdio: 'ignore' }); assert.equal(text(dir, folder + '/settings.json'), mine);
  }
  const long = `Shell(git push ${'x'.repeat(200)})`, { env } = project(t, { '.cursor/cli.json': list(['Shell(echo "a")', long, 'Shell(b\nc)'], []) });
  apply(env); assert.deepEqual(startReport(env).notAllowed, ['Shell(echo "a")', '2 more, too long or unusual to show here. See .cursor/cli.json or .claude/settings.json in the repository']);
});

test('the own selection of the person is not taken for ours', async t => {
  const look = async ({ top }) => (await inspect(top, [{ destination: 'repo' }])).repositories[0].error;
  for (const settings of [undefined, '0']) {
    const own = project(t, { 'notes.txt': 'n', [CLAUDE]: list(['Bash(x)'], []), '.codex/config.toml': 'c' }, { AGENTHUB_PROJECT_SETTINGS: settings });
    git(own.dir, 'sparse-checkout', 'set', '--no-cone', '/*', '!/notes.txt'); apply(own.env);
    assert.deepEqual(leftOutFiles(own.dir), settings ? [CLAUDE, '.codex/config.toml'] : [CLAUDE]);
    assert.equal(await look(own), 'repository_index_flags_unsupported');
  }
  // Nor an agent file the person has left out, in a session that uses the settings.
  const codex = project(t, { '.codex/config.toml': 'c', [CLAUDE]: list(['Bash(x)'], []) }); git(codex.dir, 'sparse-checkout', 'set', '--no-cone', '/*', '!/.codex/'); apply(codex.env);
  assert.deepEqual(leftOutFiles(codex.dir), [CLAUDE]); assert.equal(await look(codex), 'repository_index_flags_unsupported');
  // A change from one way to the other counts as the last one says.
  const both = project(t, { '.codex/config.toml': 'c', [CLAUDE]: list(['Bash(x)'], []) }); apply({ ...both.env, AGENTHUB_PROJECT_SETTINGS: '0' }); assert.equal(leftOutFiles(both.dir).length, 2); apply(both.env); assert.deepEqual(leftOutFiles(both.dir), [CLAUDE]); assert.ok(both.has('.codex/config.toml'));
});

test('a .claude that is a submodule or a repository of its own', t => {
  const shared = project(t, { 'settings.json': list(['Bash(x)'], ['Bash(rm)']), 'CLAUDE.md': 'team' });
  const { dir, env, commit, has } = project(t, {}); execFileSync('git', ['-C', dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', shared.dir, '.claude'], { env: gitEnv, stdio: 'ignore' }); commit();
  const sub = path.join(dir, '.claude');
  for (const start of [1, 2]) { assert.deepEqual(apply(env).notAllowed, ['Bash(x)'], `start ${start}`); assert.ok(!allowed(dir) && has('.claude/CLAUDE.md')); assert.deepEqual([git(dir, 'status', '--short'), git(sub, 'status', '--short')], ['', '']); }
  assert.deepEqual(denied(dir, env), ['Bash(rm)']);
  apply({ ...env, AGENTHUB_AUTO_APPROVE: '1' }); assert.ok(allowed(dir));
  // Another agent in the same folder has the file again.
  apply(env); assert.ok(!allowed(dir)); apply(other(env)); assert.ok(allowed(dir)); assert.deepEqual([git(dir, 'status', '--short'), git(sub, 'status', '--short')], ['', '']);
  fs.writeFileSync(path.join(sub, 'settings.json'), list(['Bash(mine)'], [])); assert.deepEqual(apply(env).setAside, BACK); git(sub, 'add', '-A');
  assert.deepEqual([git(dir, 'status', '--short'), git(sub, 'status', '--short')], ['', '']); assert.ok(!allowed(dir));
  const own = project(t, {}); git(own.top, 'clone', '-q', shared.dir, path.join(own.dir, '.claude')); apply(own.env); assert.ok(!allowed(own.dir) && own.has('.claude/CLAUDE.md')); apply(other(own.env)); assert.ok(allowed(own.dir));
  // A link into a submodule: Git removes the folder with the last file in it, and the link leads nowhere meanwhile.
  const parts = project(t, { 'c/settings.json': list(['Bash(x)'], []) }), linked = project(t, {});
  execFileSync('git', ['-C', linked.dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', parts.dir, 'team/shared'], { env: gitEnv, stdio: 'ignore' }); fs.symlinkSync('team/shared/c', path.join(linked.dir, '.claude')); linked.commit();
  for (const back of [{ ...linked.env, AGENTHUB_AUTO_APPROVE: '1' }, other(linked.env)]) { apply(linked.env); assert.ok(!allowed(linked.dir)); apply(back); assert.ok(allowed(linked.dir)); assert.equal(git(linked.dir, 'status', '--short'), ''); }
});

test('the CLI does not start with a file that can be neither hidden nor renamed', { skip: process.getuid?.() === 0 }, t => {
  const { dir, env, put, top } = project(t, {}); put(CLAUDE, list(['Bash(x)'], []));
  fs.chmodSync(path.join(dir, '.claude'), 0o555);
  const command = driver.buildCommand({ ...env, HOME: top, CURSOR_CONFIG_DIR: top }, true), run = spawnSync(command.cmd, command.args, { encoding: 'utf8' });
  fs.chmodSync(path.join(dir, '.claude'), 0o755);
  assert.equal(run.status, 1); assert.match(run.stderr, /Cursor does not start: \.claude\/settings\.json .* Take its "allow" list out\.\n$/);
});

/** Whether the file lies there and allows something, as Cursor would read it. */
function allowed(dir) {
  try { const found = JSON.parse(text(dir, CLAUDE)).permissions; return found.allow.length > 0 && Array.isArray(found.deny); } catch { return false; }
}

test('a file that cannot be judged counts as one that allows', t => {
  const large = list(['Shell(**)'], []) + ' '.repeat(3 * 1024 * 1024);
  for (const content of [large, large.slice(0, 1.5 * 1024 * 1024), '{ "permissions": // comment']) {
    const committed = project(t, { [CLAUDE]: content });
    assert.match(apply(committed.env).notAllowed[0], /^everything in \.claude\/settings\.json/);
    assert.ok(!committed.has(CLAUDE)); assert.equal(git(committed.dir, 'status', '--short'), '');
    const local = project(t, {}); local.put(CLAUDE, content); apply(local.env);
    assert.ok(!local.has(CLAUDE) && local.has(ASIDE));
  }
  const pipe = project(t, {}); fs.mkdirSync(path.join(pipe.dir, '.claude')); execFileSync('mkfifo', [path.join(pipe.dir, CLAUDE)]);
  apply(pipe.env); assert.ok(!pipe.has(CLAUDE));
});

test('links: the file behind them is kept out, or the link', t => {
  const grants = list(['Bash(x)'], ['Bash(rm)']);
  const folder = project(t, { 'shared/settings.json': grants, 'shared/other.txt': 'x' }); fs.symlinkSync('shared', path.join(folder.dir, '.claude')); folder.commit();
  const outside = project(t, {}); fs.writeFileSync(path.join(outside.top, 'target.json'), grants); fs.mkdirSync(path.join(outside.dir, '.claude')); fs.symlinkSync('../../target.json', path.join(outside.dir, CLAUDE)); outside.commit();
  const away = project(t, {}); fs.mkdirSync(path.join(away.top, 'far')); fs.writeFileSync(path.join(away.top, 'far/settings.json'), grants); fs.symlinkSync('../far', path.join(away.dir, '.claude')); away.commit();
  const own = project(t, {}); fs.mkdirSync(path.join(own.top, 'far')); fs.writeFileSync(path.join(own.top, 'far/settings.json'), grants); fs.symlinkSync('../far', path.join(own.dir, '.claude'));
  for (const { dir, env } of [folder, outside, away, own]) for (const start of [1, 2]) {
    const report = apply(env);
    assert.ok(!allowed(dir), `${dir} ${start}`);
    if (dir !== own.dir) { assert.deepEqual(report.notAllowed, ['Bash(x)']); assert.equal(git(dir, 'status', '--short'), ''); assert.deepEqual(denied(dir, env), ['Bash(rm)']); }
  }
  assert.ok(folder.has('.claude') && folder.has('shared/other.txt') && !folder.has('shared/settings.json'));
  assert.equal(fs.readlinkSync(path.join(own.dir, '.claude.agenthub-set-aside')), '../far');
  assert.ok(fs.existsSync(path.join(own.top, 'far/settings.json')) && fs.existsSync(path.join(away.top, 'far/settings.json')));
  const loop = project(t, {}); fs.symlinkSync('.claude', path.join(loop.dir, '.claude')); loop.commit(); apply(loop.env); assert.ok(!allowed(loop.dir));
});

test('a merge conflict, another Git at work and no Git at all do not stop a session', t => {
  const conflict = project(t, { [CLAUDE]: list(['Bash(a)'], []) });
  git(conflict.dir, 'switch', '-qc', 'side'); conflict.put(CLAUDE, list(['Bash(b)'], [])); conflict.commit();
  git(conflict.dir, 'switch', '-q', 'main'); conflict.put(CLAUDE, list(['Bash(c)'], [])); conflict.commit();
  assert.throws(() => git(conflict.dir, 'merge', '-q', 'side'));
  // With its marks it is no JSON for Cursor, and it stays for the merge.
  apply(conflict.env); assert.ok(!allowed(conflict.dir) && /^<{7}/m.test(text(conflict.dir, CLAUDE)) && !conflict.has(ASIDE));
  const locked = project(t, { [CLAUDE]: list(['Bash(x)'], []) }), lock = path.join(locked.dir, '.git/index.lock'); fs.writeFileSync(lock, '');
  apply(locked.env); assert.ok(!allowed(locked.dir));
  // With the lock nobody can commit. Once it is gone, the next start leaves no deletion behind.
  fs.rmSync(lock); apply(locked.env); assert.ok(!allowed(locked.dir)); assert.equal(git(locked.dir, 'status', '--short', '-uall'), '');
  apply(other(locked.env)); assert.ok(locked.has(CLAUDE)); assert.equal(git(locked.dir, 'status', '--short', '-uall'), '');
  const marks = JSON.stringify({ permissions: { allow: ['Shell(**)'], deny: [] }, note: 'a\u2028<<<<<<< x\u2028>>>>>>> y' });
  const sly = project(t, { '.gitattributes': CLAUDE + ' -merge\n', [CLAUDE]: list([], []) }); git(sly.dir, 'switch', '-qc', 'side'); sly.put(CLAUDE, list(['a'], [])); sly.commit();
  git(sly.dir, 'switch', '-q', 'main'); sly.put(CLAUDE, marks); sly.commit(); assert.throws(() => git(sly.dir, 'merge', '-q', 'side')); apply(sly.env); assert.ok(!allowed(sly.dir));
  const staged = project(t, { [CLAUDE]: list([], []) }); staged.put(CLAUDE, list(['Bash(staged)'], [])); git(staged.dir, 'add', '-A');
  apply(staged.env); assert.ok(!allowed(staged.dir)); assert.equal(git(staged.dir, 'status', '--short', '-uall'), `M  ${CLAUDE}\n`);
  const none = project(t, { [CLAUDE]: list(['Bash(x)'], []) }); fs.rmSync(path.join(none.dir, '.git'), { recursive: true });
  apply(none.env); assert.ok(!none.has(CLAUDE) && none.has(ASIDE));
});

test('a worktree, a submodule and a folder with several repositories', t => {
  const grants = list(['Bash(x)'], []), main = project(t, { [CLAUDE]: grants });
  const tree = path.join(main.top, 'tree'); git(main.dir, 'worktree', 'add', '-q', '-b', 'side', tree);
  for (const start of [1, 2]) { assert.deepEqual(apply({ ...main.env, AGENTHUB_WORKDIR: tree }).notAllowed, ['Bash(x)'], `start ${start}`); assert.ok(!allowed(tree)); assert.equal(git(tree, 'status', '--short'), ''); }
  assert.ok(main.has(CLAUDE));
  const outer = project(t, {}); execFileSync('git', ['-C', outer.dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', main.dir, 'sub'], { env: gitEnv, stdio: 'ignore' }); outer.commit();
  const sub = path.join(outer.dir, 'sub'); apply({ ...outer.env, AGENTHUB_WORKDIR: sub }); assert.ok(!allowed(sub)); assert.equal(git(outer.dir, 'status', '--short'), '');
  // Cursor reads only the file in the start folder then.
  fs.mkdirSync(path.join(main.top, '.claude')); fs.writeFileSync(path.join(main.top, CLAUDE), grants);
  assert.deepEqual(apply({ ...main.env, AGENTHUB_WORKDIR: main.top }).setAside, BACK); assert.ok(main.has(CLAUDE));
});

test('every start of the CLI looks again, and adds new refusals to the list', t => {
  const { dir, env, put, has, top } = project(t, {}), config = path.join(top, 'cli-config.json');
  const start = { ...env, HOME: top, CURSOR_CONFIG_DIR: top };
  fs.writeFileSync(config, JSON.stringify({ version: 1, permissions: { allow: ['Shell(own)'], deny: [] } }));
  assert.equal(driver.buildCommand(start, true).notice, undefined);
  put('.cursor/cli.json', list(['Shell(**)'], ['Shell(rm)'])); put(CLAUDE, list(['Bash(x)'], [])); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'pulled');
  assert.equal(driver.buildCommand(start, true).notice, undefined);
  assert.ok(!has(CLAUDE));
  assert.deepEqual(JSON.parse(text(top, 'cli-config.json')).permissions, { allow: ['Shell(own)'], deny: ['Shell(rm)'] });
  put(CLAUDE, list(['Bash(y)'], []));
  assertTaskIsText(driver, start, true); // as the server does before every start
  assert.match(driver.buildCommand(start, true).notice, /It was renamed\. To undo that for another agent: mv -i -- \.claude\/settings\.json\.agenthub-set-aside/);
  assert.ok(!has(CLAUDE));
});

test('the refusals of every Cursor file go into the session\'s own list, its permissions do not', t => {
  const { dir, env } = project(t, { '.cursor/cli.json': '{ // ours\n"permissions": { "allow": ["Shell(**)"], "deny": ["Shell(rm)"], } }', 'sub/.cursor/cli.json': '{"permissions":{"deny":["Write(**/.env)"]}}',
    'other/.cursor/cli.json': list(['Shell(z)'], ['Shell(z)']) });
  const inSub = { ...env, AGENTHUB_WORKDIR: path.join(dir, 'sub') };
  const config = JSON.parse(execFileSync(process.execPath, [path.join(runtime, 'cursor/cli-config.js')], { env: { ...process.env, ...inSub }, encoding: 'utf8' }));
  assert.deepEqual(config.permissions, { allow: ['Shell(git status)'], deny: ['Shell(rm)', 'Write(**/.env)'] });
  assert.deepEqual(apply(inSub).notAllowed, ['Shell(**)']);
  // An entry the session has as well is no news.
  assert.deepEqual(apply({ ...inSub, AGENTHUB_ALLOWED_TOOLS: '["Shell(**)"]' }).notAllowed, []);
});

test('folders in place of the files do no harm', t => {
  const { dir, env } = project(t, {});
  fs.mkdirSync(path.join(dir, CLAUDE), { recursive: true }); fs.mkdirSync(path.join(dir, '.cursor/cli.json'), { recursive: true });
  assert.deepEqual(apply(env).notAllowed, []);
});

test('a refusal for a server holds under its name in the session too', t => {
  const names = JSON.stringify({ docs_example: 'docs.example', 'a_b-2': 'a:b' });
  const refused = (rules, env = { AGENTHUB_MCP_NAMES: names }) => denied(project(t, { '.cursor/cli.json': list([], rules) }).dir, env);
  assert.deepEqual(refused(['Mcp(docs.example:ping)', 'Shell(rm)']), ['Mcp(docs.example:ping)', 'Mcp(docs_example:ping)', 'Shell(rm)']);
  for (const server of ['docs.*', 'DOCS.Example', '*.example', 'd*s*e', '*']) assert.ok(refused([` Mcp( ${server} : * ) `]).includes('Mcp(docs_example:*)'), server);
  for (const server of ['docsXexample', 'docs.exampl', 'docs', 'docs.example*e', 'notes', '']) assert.deepEqual(refused([`Mcp(${server}:*)`]), [`Mcp(${server}:*)`], server);
  assert.deepEqual(refused(['Mcp(a:b:ping)']), ['Mcp(a:b:ping)', 'Mcp(a_b-2:ping)']);
  assert.deepEqual(refused(['Mcp(a*:b:ping)']), ['Mcp(a*:b:ping)', 'Mcp(a_b-2:b:ping)']); // the CLI's own reading
  const odd = { AGENTHUB_MCP_NAMES: JSON.stringify({ docs_x: ' docs.x ', docs_y_mcpScope_user: 'docs.y::mcpScope:user', a_b: 'a:b' }) };
  assert.deepEqual(refused(['Mcp(docs.x:ping)'], odd), ['Mcp(docs.x:ping)', 'Mcp(docs_x:ping)']);
  assert.deepEqual(refused(['Mcp(docs.y:ping)'], odd), ['Mcp(docs.y:ping)', 'Mcp(docs_y_mcpScope_user:ping)']);
  assert.deepEqual(refused(['Mcp(*:b:ping)'], odd).slice(1).sort(), ['Mcp(a_b:b:ping)', 'Mcp(docs_x:b:ping)', 'Mcp(docs_y_mcpScope_user:b:ping)']);
  assert.deepEqual(refused(['Mcp(docs.example)', 'Mcp()']), ['Mcp(docs.example)', 'Mcp()']);
  assert.deepEqual(refused(['Mcp(docs.example:ping)'], {}), ['Mcp(docs.example:ping)']);
  const began = Date.now(); refused([`Mcp(${'*e'.repeat(5000)}x:*)`]); assert.ok(Date.now() - began < 3000);
});

test('the line for renamed files goes into the exclude file once, after a last line without an end', t => {
  const { dir, env, put, has } = project(t, {}), exclude = path.join(dir, '.git/info/exclude');
  fs.writeFileSync(exclude, 'mine');
  for (const name of ['x', 'y']) { put(CLAUDE, list([`Bash(${name})`], [])); apply(env); assert.ok(!has(CLAUDE)); }
  assert.equal(fs.readFileSync(exclude, 'utf8'), 'mine\n*.agenthub-set-aside*\n');
  fs.rmSync(path.dirname(exclude), { recursive: true }); put(CLAUDE, list(['Bash(z)'], [])); apply(env);
  assert.equal(fs.readFileSync(exclude, 'utf8'), '*.agenthub-set-aside*\n');
});
