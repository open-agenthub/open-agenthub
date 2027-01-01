import fs from 'node:fs';
import path from 'node:path';

/**
 * The configuration files OpenCode combines, in its order; the last one wins. Read from config/config.ts and
 * config/paths.ts of the pinned version. `repository` is false for the files under $HOME, which are the person's.
 */
export function configFiles({ directory, worktree, home }) {
  const both = (dir, repository) => ['opencode.json', 'opencode.jsonc'].map(name => ({ file: path.join(dir, name), repository }));
  const own = [path.join(home, '.config', 'opencode'), path.join(home, '.opencode')];
  const upwards = [];
  for (let dir = directory; dir; dir = path.dirname(dir)) {
    upwards.push(dir);
    if (dir === worktree || dir === path.dirname(dir)) break;
  }
  return [{ file: path.join(own[0], 'config.json'), repository: false }, ...both(own[0], false),
    ...upwards.toReversed().flatMap(dir => both(dir, !own.includes(dir))),
    ...upwards.map(dir => path.join(dir, '.opencode')).filter(dir => dir !== own[1]).flatMap(dir => both(dir, true)),
    ...both(own[1], false)];
}

/** The text of a configuration file, or undefined when there is none. */
export function readText(file, fsImpl = fs) {
  try { return fsImpl.readFileSync(file, 'utf8'); } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return undefined;
    throw error;
  }
}

/** The files a text takes in with {file:path}. A path can contain {env:NAME}, which OpenCode replaces first. */
export function includedFiles(text, dir, home) {
  const all = withEnvironment(text);
  return [...all.matchAll(/\{file:([^}]+)\}/g)].filter(match => !inComment(all, match.index))
    .map(match => resolve(match[1], dir, home));
}

/** {env:NAME} and then {file:path}, as in config/variable.ts: in the whole text, before it is parsed. */
export function withValues(text, dir, home, fsImpl = fs) {
  return withEnvironment(text).replace(/\{file:([^}]+)\}/g, (token, name, index, all) => inComment(all, index) ? token
    : JSON.stringify(fsImpl.readFileSync(resolve(name, dir, home), 'utf8').trim()).slice(1, -1));
}

const withEnvironment = text => text.replace(/\{env:([^}]+)\}/g, (_, name) => process.env[name] || '');
const inComment = (text, index) => text.slice(text.lastIndexOf('\n', index - 1) + 1, index).trimStart().startsWith('//');
const resolve = (name, dir, home) => name.startsWith('~/') ? path.join(home, name.slice(2)) : path.resolve(dir, name);

/** Parses a file's text. Strings are matched first, so that "https://" is not taken for a comment. */
export function parse(text) {
  return JSON.parse(text.replace(/^\uFEFF/, '')
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (match, string) => string ?? ' ')
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (match, string) => string ?? ''));
}
