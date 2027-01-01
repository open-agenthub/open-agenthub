'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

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
// Names at any depth, as a file, a folder or a link. `keep` are instructions inside a folder that is left out.
const SETTINGS = Object.freeze({
  // The whole folder, so that a kind of file a later version adds is left out as well.
  claude: { hide: ['.mcp.json', '.claude'], keep: ['.claude/CLAUDE.md', '.claude/AGENTS.md', '.claude/rules/**'] },
  codex: { hide: ['.codex'], keep: [] },
  // Cursor also runs the hooks of Claude Code's settings.
  cursor: { hide: ['.cursor/hooks.json', '.cursor/mcp.json', '.cursor/cli.json', '.claude/settings.json', '.claude/settings.local.json'], keep: [] },
  opencode: { hide: ['opencode.json', 'opencode.jsonc', '.opencode'], keep: [] },
  // Loads none of them (docs/project-agent-settings.md).
  openclaw: { hide: [], keep: [] }
});
const SAVED = 'agenthub-sparse-checkout.json';

function git(dir, args, input) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

function setting(dir, name) {
  try { return git(dir, ['config', '--type=bool', '--get', name]).trim() === 'true'; } catch { return false; }
}

function tracked(dir, names) {
  return names.length ? git(dir, ['ls-files', '-z', '--', ...names.map(name => ':(top,glob)**/' + name)]).split('\0').filter(Boolean) : [];
}

/** Tracked files that are left out, whether they are in the working tree or not. */
function covered(dir, { hide, keep }) {
  const kept = new Set(tracked(dir, keep));
  return [...new Set(tracked(dir, hide.flatMap(name => [name, name + '/**'])))].filter(file => !kept.has(file)).sort();
}

function files(dir) {
  const at = name => path.resolve(dir, git(dir, ['rev-parse', '--git-path', name]).trim());
  return { saved: at(SAVED), sparse: at('info/sparse-checkout') };
}

/** Also true for a link whose target is missing. */
function exists(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

/** Hides the files and returns those that are left out and those Git had to leave in place. */
function leaveOut(workdir, agent) {
  const dir = git(workdir, ['rev-parse', '--show-toplevel']).trim();
  const settings = SETTINGS[agent];
  if (!settings?.hide.length) return { leftOut: [], present: [] };
  const { saved, sparse } = files(dir);
  if (!fs.existsSync(saved)) {
    // A repository that already uses sparse-checkout gets its own selection back later.
    const on = setting(dir, 'core.sparseCheckout');
    fs.writeFileSync(saved, JSON.stringify({ on, cone: on && setting(dir, 'core.sparseCheckoutCone'),
      patterns: on ? fs.readFileSync(sparse, 'utf8') : '' }));
  }
  const before = JSON.parse(fs.readFileSync(saved, 'utf8'));
  // Later lines win, so ours come last.
  const lines = [before.on ? before.patterns.trimEnd() : '/*', ...settings.hide.map(name => '!**/' + name), ...settings.keep.map(name => '**/' + name)];
  git(dir, ['sparse-checkout', 'set', '--no-cone', '--stdin'], lines.join('\n') + '\n');
  const all = covered(dir, settings);
  const present = all.filter(file => exists(path.join(dir, file)));
  return { leftOut: all.filter(file => !present.includes(file)), present };
}

/** Brings the files back, and the repository's own sparse-checkout if it had one. */
function bringBack(workdir) {
  const dir = git(workdir, ['rev-parse', '--show-toplevel']).trim();
  const { saved } = files(dir);
  if (!fs.existsSync(saved)) return false;
  const before = JSON.parse(fs.readFileSync(saved, 'utf8'));
  if (before.on) git(dir, ['sparse-checkout', 'set', before.cone ? '--cone' : '--no-cone', '--stdin'],
    before.cone ? coneDirectories(before.patterns) : before.patterns);
  else git(dir, ['sparse-checkout', 'disable']);
  fs.rmSync(saved);
  return true;
}

/** Cone mode takes directories, but stores patterns: "/a/b/" is chosen, a second line that excludes its folders marks a mere parent. */
function coneDirectories(text) {
  const lines = text.split('\n').filter(Boolean);
  const parents = new Set(lines.filter(line => line.startsWith('!/') && line.endsWith('/*/')).map(line => line.slice(1, -2)));
  return lines.filter(line => line.startsWith('/') && line.endsWith('/') && !parents.has(line)).map(line => line.slice(1, -1)).join('\n') + '\n';
}

module.exports = { SETTINGS, bringBack, coneDirectories, covered, leaveOut };
