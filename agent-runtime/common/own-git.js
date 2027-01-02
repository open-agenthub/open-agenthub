'use strict';

const { execFileSync } = require('node:child_process');

/**
 * Git for the session agent itself: the view of changes, the check before a save, the settings a repository brings.
 *
 * Git starts programs that a repository's or a person's configuration names, and nobody has asked for these calls. So every
 * call of ours goes through here, and own-git.test.js fails for one that does not. What the agent or a person runs is not touched:
 * their hooks, filters and helpers work as always.
 */
const FIXED = {
  'core.fsmonitor': 'false', 'core.hooksPath': '/dev/null', 'core.sshCommand': '/bin/false', 'core.gitProxy': '', 'core.askPass': '/bin/false', 'core.alternateRefsCommand': '/bin/false',
  'diff.external': '', 'credential.helper': '', 'credential.interactive': 'false', 'protocol.allow': 'never', 'log.showSignature': 'false', 'gpg.program': '/bin/false'
};
// protocol.allow counts only for those without a setting of their own.
for (const name of ['ext', 'file', 'git', 'ssh', 'http', 'https', 'ftp', 'ftps']) FIXED[`protocol.${name}.allow`] = 'never';
const NAMED = /^(?:protocol\..*\.allow|filter\..*\.(?:clean|smudge|process|required)|diff\..*\.(?:command|textconv))$/s;
// Two programs that change how a file is stored, called exactly as they set themselves up. Without them every such file
// would look changed. Other filters are off, so the view shows the file as it lies there.
// Settings with which Git LFS starts a program itself.
const LFS_PROGRAM = /^lfs\.(?:extension\.|customtransfer\.|(?:.*\.)?standalonetransferagent$)/is;
const KNOWN = /^(?:git-lfs (?:clean|smudge(?: --skip)?) -- %f|git-lfs filter-process(?: --skip)?|"?git-crypt"? (?:clean|smudge)(?: --key-name=[\w-]+)?)$/;

function environment() {
  const env = { ...process.env };
  // Variables like GIT_DIR or GIT_CONFIG_COUNT from the process would take the call somewhere else.
  for (const name of Object.keys(env)) if (name.startsWith('GIT_') && !name.startsWith('GIT_TEST_')) delete env[name];
  return Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_EDITOR: 'true', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_ASKPASS: '/bin/false', SSH_ASKPASS: '/bin/false' });
}

/** As variables and not as -c, which takes the first "=" in a name for the end of it. They win over every file. */
function withSettings(env, entries) {
  return { ...env, GIT_CONFIG_COUNT: String(entries.length), ...Object.fromEntries(entries.flatMap(([name, value], index) => [[`GIT_CONFIG_KEY_${index}`, name], [`GIT_CONFIG_VALUE_${index}`, value]])) };
}

/** The filters and drivers named in any file Git reads for this folder, each with what switches it off. Reading starts nothing. */
function named(cwd, env) {
  let text = '';
  try { text = execFileSync('git', ['config', '--null', '--get-regexp', '^(filter|diff|lfs|protocol)\\.'], { cwd, env, encoding: 'utf8', timeout: 10_000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); }
  // 1: there are none. Any other: Git cannot use this folder, and then the call itself fails as well and says why.
  catch (error) { if (typeof error.status !== 'number') throw new Error('git_configuration_unreadable'); }
  const found = text.split('\0').filter(Boolean).map(entry => { const end = entry.indexOf('\n'); return end < 0 ? [entry, ''] : [entry.slice(0, end), entry.slice(end + 1)]; });
  const program = found.some(([name]) => LFS_PROGRAM.test(name));
  const filter = name => name.slice(0, name.lastIndexOf('.')), off = {};
  // All of a filter or none of it, and every value of a name counts, not only the last one.
  const foreign = new Set(found.filter(([name, value]) => NAMED.test(name) && name.startsWith('filter.') && !name.endsWith('.required') && value && (!KNOWN.test(value) || program && value.startsWith('git-lfs'))).map(([name]) => filter(name)));
  for (const [name] of found.filter(([one]) => NAMED.test(one))) {
    if (name.startsWith('protocol.')) off[name] = 'never';
    else if (name.startsWith('diff.')) off[name] = '';
    else if (foreign.has(filter(name))) for (const key of ['clean', 'smudge', 'process', 'required']) off[`${filter(name)}.${key}`] = key === 'required' ? 'false' : '';
  }
  return off;
}

/** Returns what execFile and spawn of `git` need. `settings` come last, and a name that takes several values keeps the ones before. */
function prepare(cwd, args, { variables = {}, settings = {} } = {}) {
  const base = { ...environment(), ...variables };
  const at = args.findIndex(arg => !arg.startsWith('-'));
  const extra = ['diff', 'show', 'log', 'diff-index', 'diff-files', 'diff-tree'].includes(args[at]) ? ['--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty'] : [];
  return { args: [...args.slice(0, at + 1), ...extra, ...args.slice(at + 1)], options: { cwd, env: withSettings(base, [FIXED, named(cwd, base), settings].flatMap(Object.entries)) } };
}

module.exports = { prepare };
