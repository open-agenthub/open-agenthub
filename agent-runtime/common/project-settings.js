'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { plain } = require('./mcp-entries');
const { writeTermination } = require('./model-endpoint');
const { prepare } = require('./own-git');

/**
 * Leaves a repository's own agent settings out of a session, or brings them back (#1028).
 *
 * The files stay in the repository and in its index; Git only does not write them into the working tree
 * (`git sparse-checkout`). They therefore stay away after a pull or a branch switch, `git status` is clean
 * and a commit keeps them. Editing or deleting them instead would end up in somebody's commit.
 *
 * This decides what an agent CLI loads by itself. It is not isolation: the agent still reads and runs the
 * repository's code, and can undo this.
 */
// Names at any depth, as a file, a folder or a link. One list for every agent: a session can change its
// provider, and the person made one choice. Whole folders, so that a kind of file a later version of a CLI
// adds is left out as well.
const HIDE = Object.freeze(['.claude', '.codex', '.cursor', '.opencode', '.openclaw', '.agents', '.grok', '.mcp.json', 'opencode.json', 'opencode.jsonc', 'tui.json', 'tui.jsonc']);
// Instructions inside those folders. Not `.codex/rules`: those allow or forbid commands.
const KEEP = Object.freeze(['.claude/CLAUDE.md', '.claude/AGENTS.md', '.claude/rules/**', '.cursor/rules/**']);
const ALL = Object.freeze({ hide: HIDE.map(name => '**/' + name), keep: KEEP.map(name => '**/' + name) });
const SAVED = 'agenthub-sparse-checkout.json';

function git(dir, args, input) {
  const call = prepare(dir, args);
  return execFileSync('git', call.args, { ...call.options, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

const list = text => text.split('\0').filter(Boolean);

function raw(dir, name) {
  try { return git(dir, ['config', '--get', name]).trim(); } catch { return null; }
}

function setting(dir, name) {
  try { return git(dir, ['config', '--type=bool', '--get', name]).trim() === 'true'; } catch { return false; }
}

function tracked(dir, names) {
  return git(dir, ['ls-files', '-z', '--', ...names.map(name => ':(top,glob)' + name)]).split('\0').filter(Boolean);
}

/** Tracked files that are left out, whether they are in the working tree or not. */
function covered(dir, rules = ALL) {
  const kept = new Set(rules.keep.length ? tracked(dir, rules.keep) : []);
  return [...new Set(tracked(dir, rules.hide.flatMap(name => [name, name + '/**'])))].filter(file => !kept.has(file)).sort();
}

function files(dir) {
  const at = name => path.resolve(dir, git(dir, ['rev-parse', '--git-path', name]).trim());
  return { saved: at(SAVED), sparse: at('info/sparse-checkout') };
}

/** Also true for a link whose target is missing. */
function exists(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

/** A pattern for one file. */
function exactly(file) {
  if (/[\r\n]/.test(file)) throw new Error('A file name has a line break: ' + file);
  return '/' + file.replace(/[\\*?[\]]/g, '\\$&').replace(/ $/, '\\ ');
}

/** The repository's own selection from before the files were left out, or null. */
function savedState(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return JSON.parse(text);
}

/** Files that differ from the index, also those with a merge conflict. */
function changed(dir) {
  return new Set(git(dir, ['--no-optional-locks', 'diff', '--name-only', '-z', '--no-ext-diff', '--']).split('\0').filter(Boolean));
}

/** Hides the files and returns those that are left out and those that stay because of local changes. */
function leaveOut(workdir, rules = ALL) {
  const dir = git(workdir, ['rev-parse', '--show-toplevel']).trim();
  const { saved, sparse } = files(dir);
  let before = savedState(saved);
  if (!before) {
    // A repository that already uses sparse-checkout gets its own selection back later. Until then only the
    // instructions it had selected stay: a general pattern for them would add those of other folders.
    const on = setting(dir, 'core.sparseCheckout');
    const selected = on ? new Set(list(git(dir, ['ls-files', '-t', '-z'])).filter(line => line.startsWith('H ')).map(line => line.slice(2))) : null;
    before = { on, cone: raw(dir, 'core.sparseCheckoutCone'), patterns: on ? fs.readFileSync(sparse, 'utf8') : '',
      keep: on ? tracked(dir, ALL.keep).filter(file => selected.has(file)) : [] };
    // Created, never overwritten: a second state would hold our own patterns as if they were the repository's.
    fs.writeFileSync(saved, JSON.stringify(before), { flag: 'wx' });
  }
  // Which files are missing because of us and not because of the person's own selection.
  if (JSON.stringify(before.rules) !== JSON.stringify(rules)) {
    before.rules = rules;
    fs.writeFileSync(saved + '.new', JSON.stringify(before)); fs.renameSync(saved + '.new', saved);
  }
  // A file somebody deleted without committing it keeps its place in the selection. Git would otherwise take
  // the deletion for its own and bring the file back later.
  const settings = covered(dir, rules), deleted = new Set(list(git(dir, ['ls-files', '--deleted', '-z'])).filter(file => settings.includes(file)));
  const all = settings.filter(file => !deleted.has(file));
  // Later lines win, so ours come after the repository's own.
  const wanted = [before.on ? before.patterns.trimEnd() : '/*', ...rules.hide.map(name => '!' + (name.startsWith('**/') ? '' : '/') + name),
    ...(before.on && rules.keep.length ? before.keep.map(exactly) : rules.keep), ...[...deleted].sort().map(exactly)].join('\n') + '\n';
  const state = () => {
    const present = all.filter(file => exists(path.join(dir, file))), edited = present.length ? changed(dir) : new Set();
    return { leftOut: all.filter(file => !present.includes(file)), present: present.filter(file => edited.has(file)), wrong: present.filter(file => !edited.has(file)) };
  };
  let now = state();
  // The normal second start changes nothing. It then needs no lock, so one left by a killed pod cannot stop it.
  const set = setting(dir, 'core.sparseCheckout') && fs.existsSync(sparse) && fs.readFileSync(sparse, 'utf8').trimEnd() === wanted.trimEnd();
  if (!set || now.wrong.length) {
    git(dir, ['sparse-checkout', 'set', '--no-cone', '--stdin'], wanted);
    now = state();
  }
  if (now.wrong.length) throw new Error('Git left these files in the folder: ' + names(now.wrong));
  return { leftOut: now.leftOut, present: now.present };
}

/** What an earlier start left out of this repository, as far as it is still missing. */
function leftOutFiles(dir) {
  const before = savedState(files(dir).saved);
  return before ? covered(dir, before.rules).filter(file => !exists(path.join(dir, file))) : [];
}

/** Brings the files back, and the repository's own sparse-checkout if it had one. */
function bringBack(workdir) {
  const dir = git(workdir, ['rev-parse', '--show-toplevel']).trim();
  const { saved } = files(dir);
  const before = savedState(saved);
  if (!before) return false;
  if (before.on) {
    // The file itself and not a new `set`, which takes directories in cone mode and would have to guess them.
    fs.writeFileSync(files(dir).sparse, before.patterns);
    if (before.cone === null) git(dir, ['config', '--worktree', '--unset-all', 'core.sparseCheckoutCone']);
    else git(dir, ['config', '--worktree', 'core.sparseCheckoutCone', before.cone]);
    git(dir, ['sparse-checkout', 'reapply']);
  }
  else git(dir, ['sparse-checkout', 'disable']);
  fs.rmSync(saved);
  return true;
}

/** Repositories inside this one in which a file is left out: a `.claude` that is a submodule or a clone of its own. */
function inside(dir) {
  const found = exists(path.join(dir, '.claude/.git')) ? [path.join(dir, '.claude')] : [];
  const walk = folder => { for (const entry of fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }) : []) {
    const at = path.join(folder, entry.name);
    if (!entry.isDirectory()) continue;
    if (!exists(path.join(at, 'HEAD'))) { walk(at); continue; } // a part of the submodule's name
    // Git keeps this folder also for a submodule that is gone, and then cannot use it.
    if (exists(path.join(at, SAVED))) try { found.push(path.resolve(at, git(at, ['config', '--get', 'core.worktree']).trim())); } catch {}
    walk(path.join(at, 'modules'));
  } };
  walk(path.resolve(dir, git(dir, ['rev-parse', '--git-path', 'modules']).trim()));
  return [...new Set(found)].filter(exists);
}

/**
 * The repository the session starts in, or with several of them those in its folder. Only a folder without any
 * `.git` is none: if there is one and Git cannot use it, the files are still there for a CLI to read.
 */
function repositoriesOf(workdir) {
  const start = fs.existsSync(workdir) ? fs.realpathSync(workdir) : path.resolve(workdir);
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (exists(path.join(dir, '.git'))) return [usable(dir)];
    if (dir === path.dirname(dir)) break;
  }
  if (!fs.existsSync(start)) return [];
  return fs.readdirSync(start, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && exists(path.join(start, entry.name, '.git'))).map(entry => usable(path.join(start, entry.name)));
}

function usable(dir) {
  const top = git(dir, ['rev-parse', '--show-toplevel']).trim();
  if (top !== dir) throw new Error('Git does not use the repository in ' + dir);
  return dir;
}

const KEPT = /(?:^|\/)(?:\.claude\/(?:CLAUDE|AGENTS)\.md|\.(?:claude|cursor)\/rules\/.+)$/;

/** Settings that lie in the folder, found without Git. Not in installed packages or Claude Code's own worktrees. */
function lying(root, skip = []) {
  const found = [];
  const walk = (dir, inside) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name), hidden = inside || HIDE.includes(entry.name);
      if (entry.isDirectory()) {
        if (!['.git', 'node_modules'].includes(entry.name) && !skip.includes(file) && !file.endsWith('/.claude/worktrees')) walk(file, hidden);
      } else if (hidden && !KEPT.test(file.slice(root.length + 1))) found.push(path.relative(root, file));
    }
  };
  if (fs.existsSync(root)) walk(root, false);
  return found;
}

const reportFile = env => env.AGENTHUB_PROJECT_SETTINGS_REPORT || '/tmp/agenthub-project-settings.json';

/** One start of a session: leaves the settings out, or brings back what an earlier start left out. */
function apply(env = process.env, report = reportFile(env)) {
  const workdir = env.AGENTHUB_WORKDIR || '/workspace', out = env.AGENTHUB_PROJECT_SETTINGS === '0';
  const result = { leftOut: [], present: [], own: [] };
  const add = (key, dir, list) => result[key].push(...list.map(file => path.relative(base, path.join(dir, file))));
  const repositories = repositoriesOf(workdir), base = fs.existsSync(workdir) ? fs.realpathSync(workdir) : workdir;
  // Cursor also goes by what a repository allows for Claude Code (docs/cursor-permissions.md).
  const cursor = env.AGENTHUB_STATE_DIR === '.cursor' ? require('../cursor/project-permissions') : null;
  for (const dir of repositories) {
    if (!out) {
      // For Cursor the repository it starts in comes below.
      if (!cursor || !(base === dir || base.startsWith(dir + path.sep))) {
        bringBack(dir);
        for (const repository of inside(dir)) try { bringBack(repository); } catch { console.log('[entrypoint] WARN: Git cannot use the repository in ' + plain(path.relative(dir, repository), 200)); }
      }
      continue;
    }
    const { leftOut, present } = leaveOut(dir);
    add('leftOut', dir, leftOut); add('present', dir, present);
    // The last word has the folder, not Git.
    const tracked = new Set(covered(dir)), here = lying(dir).filter(file => !present.includes(file));
    const wrong = here.filter(file => tracked.has(file));
    if (wrong.length) throw new Error('These files are still in the folder: ' + names(wrong));
    add('own', dir, here);
  }
  if (out && !repositories.some(dir => base === dir || base.startsWith(dir + path.sep))) add('own', base, lying(base, repositories));
  if (cursor) {
    cursor.keepOut(workdir, env); // The driver looks again before every start of the CLI, and does not start it with the file.
    result.setAside = cursor.renamed(workdir);
    for (const key of ['present', 'own']) result[key] = result[key].filter(file => exists(path.join(base, file)));
    result.notAllowed = cursor.notAllowed(workdir, env);
  }
  fs.rmSync(report, { force: true });
  if (Object.values(result).some(list => list.length)) fs.writeFileSync(report, JSON.stringify(result), { mode: 0o600, flag: 'wx' });
  return result;
}

const MAX_NAMES = 10;
// A command is never shortened (cursor/project-permissions.js): half of one can be a valid one for another file.
const commands = list => list.slice(0, MAX_NAMES).join('; ') + (list.length > MAX_NAMES ? `; and ${list.length - MAX_NAMES} more` : '');
function names(files) {
  const list = files.filter(file => typeof file === 'string').map(file => plain(file, 120));
  return list.slice(0, MAX_NAMES).join(', ') + (list.length > MAX_NAMES ? ` and ${list.length - MAX_NAMES} more` : '');
}

/** What the agent is told, or ''. Without it the agent takes the missing files for deleted ones. */
function projectSettingsText(report = reportFile(process.env)) {
  let result;
  try { result = JSON.parse(fs.readFileSync(report, 'utf8')); } catch { return ''; }
  const { leftOut = [], present = [], own = [], notAllowed = [], setAside = [] } = result;
  return [
    ...(leftOut.length ? ['The session owner left out the agent settings that the repository brings: ' + names(leftOut) + '. They are in Git '
      + '(`git show HEAD:<file>`) but not in the folder. Do not create or restore them; if the task needs one, tell the user to allow the '
      + 'repository\'s agent settings for this session.'] : []),
    ...(own.length ? ['In the folder but not from the repository, and used: ' + names(own) + '.'] : []),
    ...(present.length ? ['Still in the folder because of local changes or a merge conflict: ' + names(present) + '.'] : []),
    ...(notAllowed.length ? ['The repository allows these for Cursor, but only what the session itself allows counts: ' + names(notAllowed)
      + '. If the task needs one that is refused, tell the user to add it to the allowed tools of this session.'] : []),
    ...(setAside.length ? ['A changed file of the user was renamed, because it allows commands for Cursor. Git ignores the new name. Do not delete it. To undo this for another agent: ' + commands(setAside)] : [])
  ].join('\n');
}

/** For the hub, whenever the session is to run without them. No file says that there was nothing to leave out; one that
 * cannot be read says nothing, and the person is told that no answer came. */
function startReport(env = process.env) {
  let result = {};
  try { result = JSON.parse(fs.readFileSync(reportFile(env), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') return null; }
  if (!result || !['leftOut', 'present', 'own'].every(key => result[key] === undefined || Array.isArray(result[key]))) return null;
  const own = env.AGENTHUB_PROJECT_SETTINGS === '0', cursor = ['notAllowed', 'setAside'].filter(key => Array.isArray(result[key]) && result[key].length);
  if (!own && !cursor.length) return null;
  const clip = files => (files || []).filter(file => typeof file === 'string').map(file => plain(file, 200)).filter(Boolean).slice(0, 50);
  return { leftOut: clip(result.leftOut), present: clip(result.present), own: clip(result.own), ...Object.fromEntries(cursor.map(key => [key, result[key].filter(line => typeof line === 'string').slice(0, 50)])) };
}

// The session list shows this and nothing else of a start that failed here.
const FAILED = 'The session did not start, because the agent settings of the repository could not be left out. '
  + 'Start it again, or edit the session and allow the repository\'s agent settings.';

// Before the start below: cursor/project-permissions.js asks for these while it runs.
module.exports = { ALL, HIDE, KEEP, exactly, apply, projectSettingsText, startReport, repositoriesOf, bringBack, covered, leaveOut, leftOutFiles };

if (require.main === module) {
  try {
    const { leftOut, present, own, notAllowed = [], setAside = [] } = apply();
    if (leftOut.length) console.log('[entrypoint] Repository agent settings left out: ' + names(leftOut));
    if (present.length) console.log('[entrypoint] WARN: repository agent settings with local changes stay in place: ' + names(present));
    if (notAllowed.length) console.log('[entrypoint] Allowed by the repository for Cursor, not by the session: ' + names(notAllowed));
    if (setAside.length) console.log('[entrypoint] WARN: a changed file was renamed, because it allows commands for Cursor. To undo this for another agent: ' + commands(setAside));
    if (own.length) console.log('[entrypoint] Agent settings that are not from the repository stay in place: ' + names(own));
  } catch (error) {
    // Git explains after its first line; that line names the cause, for example the lock file.
    const lines = String(error.stderr || error.message).trim().split('\n');
    const reason = plain(lines.find(line => /^(?:fatal|error):/.test(line)) || lines[0], 300);
    console.error('[entrypoint] ' + FAILED + ' Reason: ' + reason);
    // Bringing files back can fail as well. The session then has fewer settings than it may have, and starts.
    if (process.env.AGENTHUB_PROJECT_SETTINGS === '0') {
      writeTermination(FAILED + ' Reason: ' + reason);
      process.exitCode = 1;
    }
  }
}
