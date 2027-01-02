'use strict';

// What a project allows for Cursor does not count in a session: the session's own allow list decides
// (docs/cursor-permissions.md). What a project forbids still counts.
//
// Cursor takes permissions from two project files. `.cursor/cli.json` replaces ours; the driver switches it off
// (--disable-project-configs). `.claude/settings.json` is added to ours and has no switch. While it allows something, Git
// keeps it out of the folder (common/project-settings.js); what Git cannot hide gets another name. That happens before
// every start of the CLI, because a pull can bring the file while the pod runs.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { plain } = require('../common/mcp-entries');
const { configuredNames } = require('../common/mcp-names');
const { plainJson, projectRoot } = require('./project-mcp');
const { prepare } = require('../common/own-git');

const CLAUDE_FILE = '.claude/settings.json';
// A name of our own, so that one line in Git's exclude file can never mean a file of somebody else.
const SUFFIX = '.agenthub-set-aside';
const MAX_BYTES = 1024 * 1024;
const MAX_LINKS = 20;
const UNKNOWN = `everything in ${CLAUDE_FILE} (too large or not readable as JSON)`;
// What `git add -N` puts into the index for a file that Git does not have yet (SHA-1 and SHA-256).
const EMPTY = ['e69de29bb2d1d6434b8b29ae775ad8c2e48c5391', '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813'];

/** Only `cursor -p --force` does not go by the list, so everything else does, an interactive session included. */
const listCounts = env => (env.AGENTHUB_MODE || 'interactive').toLowerCase() === 'interactive' || env.AGENTHUB_AUTO_APPROVE !== '1';
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const stat = file => { try { return fs.lstatSync(file, { throwIfNoEntry: false }); } catch { return undefined; } };
// Half a command or entry can be a valid one that means something else, so a person gets it whole or not at all. The hub
// takes at most 200 characters, and none that can change the order or the lines of a text.
const whole = text => text.isWellFormed() && Array.from(text).length <= 200 && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(text);
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The text; undefined if there is no such file; null if it is there and cannot be judged. */
function read(file) {
  // Not blocking, and checked after opening: the repository can hold a pipe or a link to a device here.
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); } catch (error) { return ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code) ? undefined : null; }
  try {
    const found = fs.fstatSync(fd);
    if (found.isDirectory()) return undefined;
    return found.isFile() && found.size <= MAX_BYTES ? fs.readFileSync(fd, 'utf8') : null;
  } catch { return null; } finally { fs.closeSync(fd); }
}

function git(root, args, input) {
  const call = prepare(root, args);
  return execFileSync('git', call.args, { ...call.options, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 2 * MAX_BYTES });
}

const inside = (root, file) => { const name = path.relative(root, file); return Boolean(name) && name !== '..' && !name.startsWith('../') && !path.isAbsolute(name); };

/** The repository that holds the file: `.claude` can be a submodule that several projects share. */
function holder(root, file) {
  let dir = path.dirname(file);
  while (inside(root, dir) && !stat(dir)) dir = path.dirname(dir);
  try { const top = git(dir, ['rev-parse', '--show-toplevel']).trim(); return inside(root, top) ? top : root; } catch { return root; }
}

/** What Git's index has at this path, or null. A file with a merge conflict has no content to go by (`hash` is null). */
function tracked(root, file) {
  if (!inside(root, file)) return null;
  const repo = holder(root, file), name = path.relative(repo, file);
  try {
    const lines = git(repo, ['ls-files', '-s', '-z', '--', `:(top,literal)${name}`]).split('\0').filter(line => line.endsWith('\t' + name));
    const [mode, hash] = (lines[0] ?? '').split(/\s/);
    return !lines.length || EMPTY.includes(hash) ? null : { repo, name, file, link: mode === '120000', hash: lines.length === 1 ? hash : null };
  } catch { return null; }
}

function stored(entry) {
  if (!entry?.hash) return entry ? null : undefined;
  try { return Number(git(entry.repo, ['cat-file', '-s', entry.hash])) <= MAX_BYTES ? git(entry.repo, ['cat-file', 'blob', entry.hash]) : null; } catch { return null; }
}

/** Compared by content: `git diff` says nothing about a file that somebody marked with --assume-unchanged. */
function changed({ repo, file, ...entry }) {
  const here = stat(file);
  if (!here) return false;
  if (!entry.hash || here.isSymbolicLink() !== entry.link) return true;
  return git(repo, entry.link ? ['hash-object', '--stdin'] : ['hash-object', `--path=${entry.name}`, file], entry.link ? fs.readlinkSync(file) : undefined).trim() !== entry.hash;
}

/**
 * The Claude file as the system opens it: its text, and the links and the file on the way, each with its real path. What
 * is not in the folder is followed in Git's index, so that every start decides about the file as it would be there.
 */
function claudeFile(root) {
  const links = [], rest = CLAUDE_FILE.split('/');
  let at = root, last;
  while (rest.length && links.length < MAX_LINKS) {
    const part = rest.shift();
    if (part === '..') at = path.dirname(at);
    if (['', '.', '..'].includes(part)) continue;
    const file = path.join(at, part), here = stat(file), entry = here ? null : tracked(root, file);
    const target = here?.isSymbolicLink() ? fs.readlinkSync(file) : entry?.link ? stored(entry) : null;
    if (target === null) { at = file; continue; }
    links.push(file);
    if (!rest.length) last ??= file;
    if (path.isAbsolute(target)) at = '/';
    rest.unshift(...target.split('/'));
  }
  // Never judge another file than the one that is opened.
  const text = read(path.join(root, CLAUDE_FILE)), behind = text === undefined ? read(at) : text; // behind a hidden link
  return { text: behind === undefined ? stored(tracked(root, at)) : behind, lies: text !== undefined,
    // What can be taken away, the nearest first and never outside the project: other projects can use that as well. A link
    // at the file itself is enough; the project can need its target elsewhere.
    way: (last && inside(root, last) ? [last] : [at, ...links.reverse()]).filter(file => inside(root, file)) };
}

/** The permissions in a text, or null if it cannot be judged. */
function claudePermissions(text) {
  let found;
  if (text === null) return null;
  try { found = JSON.parse(text ?? '{}')?.permissions; } catch { return null; }
  // Cursor takes the file only with both lists.
  return found && strings(found.allow) && strings(found.deny) ? { allow: found.allow, deny: found.deny } : { allow: [], deny: [] };
}

/** Every `.cursor/cli.json` from the project's root down to the start folder, as Cursor looks for them. */
function cursorFiles(root, workdir) {
  const parts = path.relative(root, workdir).split(path.sep).filter(Boolean);
  return [root, ...parts.map((_, index) => path.join(root, ...parts.slice(0, index + 1)))]
    .map(dir => read(path.join(dir, '.cursor', 'cli.json'))).filter(Boolean).map(text => {
      let found;
      try { found = JSON.parse(plainJson(text))?.permissions; } catch {}
      // Without one of the lists the file would end the start, so what is there can be kept.
      return { allow: strings(found?.allow) ? found.allow : [], deny: strings(found?.deny) ? found.deny : [] };
    });
}

function folders(workdir = '/workspace') {
  const start = fs.existsSync(workdir) ? fs.realpathSync(workdir) : path.resolve(workdir);
  return { start, root: projectRoot(start) };
}

/** Another name for a file that Git cannot hide. It is the person's own, so it is no part of `git add -A` either. */
function rename(root, file) {
  if (!inside(root, file)) throw new Error('Not a file of this project: ' + file);
  const repo = holder(root, file);
  let to = file + SUFFIX;
  for (let i = 2; stat(to); i++) to = `${file}${SUFFIX}-${i}`;
  fs.renameSync(file, to);
  try {
    const exclude = path.resolve(repo, git(repo, ['rev-parse', '--git-path', 'info/exclude']).trim()), line = `*${SUFFIX}*`;
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    const fd = fs.openSync(exclude, 'a+'); // one file for both, whatever happens to its name in between
    try {
      const before = fs.readFileSync(fd, 'utf8');
      if (!before.split('\n').includes(line)) fs.writeSync(fd, `${before && !before.endsWith('\n') ? '\n' : ''}${line}\n`);
    } finally { fs.closeSync(fd); }
  } catch { /* No repository. */ }
}

const LOOK = `a name too long or unusual to show here. Look in the project for the one that ends in ${SUFFIX}`;

/** The renamed files that lie there, each as the command that gives it its name back. */
function renamed(workdir) {
  const { root } = folders(workdir), word = text => /^[\w./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
  // Over a linked folder one file has two paths.
  const real = file => { try { return path.join(fs.realpathSync(path.dirname(file)), path.basename(file)); } catch { return file; } };
  return [...new Set([path.join(root, CLAUDE_FILE), path.join(root, '.claude'), ...claudeFile(root).way].map(real))].flatMap(file => {
    let names = [];
    try { names = fs.readdirSync(path.dirname(file)).filter(name => name.startsWith(path.basename(file) + SUFFIX)); } catch {}
    return names.sort().map(name => `mv -i -- ${word(path.relative(root, path.join(path.dirname(file), name)))} ${word(path.relative(root, file))}`);
  }).map(command => plain(command, 200) === command ? command : LOOK); // also in the agent's instructions
}

/**
 * Keeps the Claude file out of the folder while it allows something. Returns whether nothing there allows anything any
 * more; that is only false if a file can be neither hidden nor renamed.
 */
function keepOut(workdir, env = process.env) {
  const { ALL, bringBack, exactly, leaveOut } = require('../common/project-settings');
  const { root } = folders(workdir), out = env.AGENTHUB_PROJECT_SETTINGS === '0';
  // More than once: behind a link that is gone there can be another file.
  for (let round = 0; round < 4; round++) {
    const { text, lies, way } = claudeFile(root), found = claudePermissions(text);
    const entry = way.map(file => tracked(root, file)).find(Boolean);
    // No JSON and the marks of a merge: Cursor takes nothing from it, and without the file `git add -A` would end the merge with a deletion.
    const merging = lies && !found && entry?.hash === null && /(?:^|\n)<{7} [^]*\n>{7} /.test(text ?? '');
    if (!listCounts(env) || merging || found?.allow.length === 0) {
      // No repository, or Git cannot now: then there are fewer files than there may be.
      if (!round && !out) for (const repo of new Set([root, entry?.repo ?? root])) try { bringBack(repo); } catch {}
      return true;
    }
    try {
      if (!entry) { if (lies) rename(root, way.at(-1)); continue; }
      const { repo, file } = entry, all = out && repo === root;
      // The person's change gets another name, and the committed file comes back for Git to hide. The same for a file that
      // an earlier start could only rename: missing, it would be a deletion in the next commit.
      if (changed(entry)) rename(root, file);
      if (entry.hash && !stat(file) && stat(file + SUFFIX) && git(repo, ['ls-files', '-d', '--', `:(top,literal)${entry.name}`])) {
        git(repo, ['checkout-index', '-f', '-u', '--', entry.name]);
        if (!all) continue; // The committed one may allow nothing.
      }
      const hide = exactly(entry.name).slice(1), rules = { hide: [...(all ? ALL.hide : []), hide], keep: all ? ALL.keep : [] };
      for (let attempt = 1; ; attempt++) {
        try { leaveOut(repo, rules); break; } catch (error) { if (attempt === 5) throw error; pause(300); } // another Git at work
      }
    } catch { /* seen below */ }
    if (read(path.join(root, CLAUDE_FILE)) === undefined) return true;
    try { if (entry) rename(root, entry.file); } catch { /* seen in the next round */ }
  }
  return read(path.join(root, CLAUDE_FILE)) === undefined;
}

// The CLI compares a server's name without spaces around it and without its own mark for where the server comes from.
const compared = name => { const mark = name.lastIndexOf('::mcpScope:'); return (mark < 0 ? name : name.slice(0, mark)).trim(); };

/** With "*" for anything, as the CLI does it. No regular expression: the project chooses the pattern, and many "*" would take ages. */
function matches(pattern, name) {
  const [first, ...rest] = pattern.toLowerCase().split('*'), last = rest.pop(), text = name.toLowerCase();
  if (last === undefined) return text === first;
  let at = first.length;
  for (const part of rest) { const found = text.indexOf(part, at); if (found < 0) return false; at = found + part.length; }
  return text.startsWith(first) && text.endsWith(last) && text.length - last.length >= at;
}

/**
 * A refusal for "docs.example" has to hold when the session calls that server "docs_example" (docs/mcp-server-names.md). It is
 * added and not replaced, because the project can have a server of its own with the written name.
 */
function withSessionNames(entries, env) {
  const names = configuredNames(env);
  return entries.flatMap(entry => {
    const rule = /^\s*Mcp\s*\((.*)\)\s*$/.exec(entry)?.[1].trim();
    if (!rule) return [entry];
    return [entry, ...names.flatMap(([given, name]) => {
      const first = rule.indexOf(':'), whole = name.trim(), tools = [];
      if (first >= 0 && matches(rule.slice(0, first).trim(), compared(name))) tools.push(rule.slice(first + 1));
      // The CLI ends the server at the first colon. A name that holds one is meant as it is written, so that counts as well.
      if (whole.includes(':') && rule.toLowerCase().startsWith(whole.toLowerCase() + ':')) tools.push(rule.slice(whole.length + 1));
      return tools.map(tool => `Mcp(${given}:${tool.trim()})`);
    })];
  });
}

/** The project's refusals, for our own list. Only what lies in the folder when the settings are left out. */
function denied(workdir, env = process.env) {
  const { start, root } = folders(workdir);
  const claude = env.AGENTHUB_PROJECT_SETTINGS === '0' ? null : claudePermissions(claudeFile(root).text);
  return [...new Set(withSessionNames([...cursorFiles(root, start), ...(claude ? [claude] : [])].flatMap(found => found.deny), env))];
}

// Entries stand in the session's list as in the project's file, except that an MCP tool has no "Mcp()" around it.
function ownEntries(env) {
  const list = (name, form) => { try { const own = JSON.parse(env[name] || '[]'); return strings(own) ? own.map(item => form(item.trim())) : []; } catch { return []; } };
  return new Set([...list('AGENTHUB_ALLOWED_TOOLS', item => item), ...list('AGENTHUB_ALLOWED_COMMANDS', item => `Shell(${item})`),
    ...list('AGENTHUB_ALLOWED_MCP_TOOLS', item => `Mcp(${item})`)]);
}

/** What the project allows and the session does not, for the person. */
function notAllowed(workdir, env = process.env) {
  if (!listCounts(env)) return [];
  const { start, root } = folders(workdir), text = env.AGENTHUB_PROJECT_SETTINGS === '0' ? undefined : claudeFile(root).text;
  const claude = claudePermissions(text)?.allow ?? [UNKNOWN], own = ownEntries(env);
  const entries = [...new Set([...cursorFiles(root, start).flatMap(found => found.allow), ...claude].map(entry => entry.trim()))].filter(entry => entry && !own.has(entry));
  const shown = entries.filter(whole), more = entries.length - shown.length;
  return more ? [...shown, `${more} more, too long or unusual to show here. See .cursor/cli.json or ${CLAUDE_FILE} in the repository`] : shown;
}

/** Before every start of the CLI. `problem` is why it must not start, `notice` a line for the person; both can be missing. */
function beforeStart(env = process.env) {
  const before = renamed(env.AGENTHUB_WORKDIR);
  if (!keepOut(env.AGENTHUB_WORKDIR, env)) return { problem: `Cursor does not start: ${CLAUDE_FILE} allows commands that only the session can allow, and it can be neither hidden nor renamed. Take its "allow" list out.` };
  const config = path.join(env.CURSOR_CONFIG_DIR || path.join(env.HOME || '/home/agent', '.cursor'), 'cli-config.json');
  try {
    const own = JSON.parse(fs.readFileSync(config, 'utf8')), had = own.permissions.deny || [], deny = [...new Set([...had, ...denied(env.AGENTHUB_WORKDIR, env)])];
    if (deny.length !== had.length) fs.writeFileSync(config, JSON.stringify({ ...own, permissions: { ...own.permissions, deny } }, null, 2) + '\n', { mode: 0o600 });
  } catch { /* The entrypoint writes it; a CLI without it has no allow list either. */ }
  const now = renamed(env.AGENTHUB_WORKDIR).filter(line => !before.includes(line));
  return now.length ? { notice: `A changed file allows commands for Cursor, which only the session can do. It was renamed. To undo that for another agent: ${now.join('; ')}` } : {};
}

module.exports = { beforeStart, denied, keepOut, listCounts, notAllowed, renamed };
