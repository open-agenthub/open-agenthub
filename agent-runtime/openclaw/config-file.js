'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const path = require('node:path');

const WRITTEN = 'openclaw.agenthub-limited.json'; // exactly what session-rules.js wrote for a session without auto-approve
const exists = file => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The object in a file, or undefined: not there, not a file, empty, or no JSON object. */
function parsed(file) {
  try {
    const value = fs.lstatSync(file).isFile() ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
    return isObject(value) ? value : undefined;
  } catch { return undefined; }
}

const NEW = '.agenthub-new-', UNFINISHED = /^\.agenthub-new-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-old)?$/;

/**
 * Writes a file of ours, whatever lies in its place: a link, a folder, one without write permission. The old one stays until the
 * new one is complete: a pod can be stopped at any moment, and the disk can be full.
 */
function put(file, text) {
  const dir = path.dirname(file), fresh = path.join(dir, NEW + randomUUID());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`${path.basename(dir)} is a link`);
  try {
    fs.writeFileSync(fresh, text, { mode: 0o600, flag: 'wx', flush: true });
    // A file takes the place of a file or a link, but not of a folder.
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) fs.renameSync(file, `${fresh}-old`);
    fs.renameSync(fresh, file);
  } catch (error) { fs.rmSync(fresh, { force: true }); throw error; }
  fs.rmSync(`${fresh}-old`, { recursive: true, force: true });
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || fs.readFileSync(file, 'utf8') !== text) throw new Error(`${path.basename(file)} could not be written`);
}

/** What a start that was stopped has left of put(). */
function removeUnfinished(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* not there */ }
  for (const name of names) if (UNFINISHED.test(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
}

const nextName = (file, why) => { let to = `${file}.${why}`; for (let number = 2; exists(to); number++) to = `${file}.${why}.${number}`; return to; };

/** Gives a file a name of its own, `<as>.<why>`. Nothing is overwritten. */
function keepAside(file, why, as = file) {
  try { if (fs.lstatSync(file).isFile()) fs.chmodSync(file, 0o600); } catch { /* it keeps the mode it has */ }
  fs.renameSync(file, nextName(as, why));
}

/** The text of a file; undefined if there is none, and null if it cannot be read or is no file. That is not an empty one. */
function readText(file) {
  if (!exists(file)) return undefined;
  try { return fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null; } catch { return null; }
}

/**
 * Keeps a file that cannot be read as `<file>.unreadable`, and lets `replace` write another one. It gets a second name and is there
 * under both until then, so a start that ends in between finds the same again. A folder, and a file system without such links,
 * only allow a new name: if the start ends just then, the file counts as deleted, but it is kept.
 */
function replaceUnreadable(file, replace) {
  const id = name => { const stat = fs.lstatSync(name, { bigint: true }); return `${stat.dev} ${stat.ino}`; }, dir = path.dirname(file);
  let kept = fs.readdirSync(dir).filter(name => name.startsWith(path.basename(file) + '.unreadable')).map(name => path.join(dir, name)).find(name => id(name) === id(file));
  if (!kept) {
    kept = nextName(file, 'unreadable');
    try { fs.linkSync(file, kept); } catch { fs.renameSync(file, kept); }
  }
  replace();
  try { if (fs.lstatSync(kept).isFile()) fs.chmodSync(kept, 0o600); } catch { /* it keeps the mode it has */ }
}

/** The same with a copy of the file or of `text`, once for the same: the file itself stays until another takes its place. */
function keepCopy(file, why, text = fs.readFileSync(file, 'utf8')) {
  const start = `${path.basename(file)}.${why}`;
  const there = fs.readdirSync(path.dirname(file)).filter(name => name.startsWith(start)).map(name => path.join(path.dirname(file), name));
  const equal = copy => { try { return fs.lstatSync(copy).isFile() && fs.readFileSync(copy, 'utf8') === text; } catch { return false; } };
  if (!there.some(equal)) put(nextName(file, why), text);
}

/**
 * The configuration of OpenClaw. One that cannot be read is no change that somebody made: it is kept, and the session goes on
 * with what AgentHub wrote last. Taken for an empty one, everything in it would count as deleted.
 */
function readConfig(file) {
  const value = parsed(file), written = path.join(path.dirname(file), WRITTEN);
  if (value) return value;
  if (exists(file)) keepAside(file, 'unreadable');
  const last = parsed(written);
  // Otherwise a later look could read it after all, and find everything deleted.
  if (!last && exists(written)) keepAside(written, 'unreadable');
  return last ?? {};
}

module.exports = { exists, isObject, keepAside, keepCopy, parsed, put, readConfig, readText, removeUnfinished, replaceUnreadable, WRITTEN };
