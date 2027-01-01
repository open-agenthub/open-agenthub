import fs from 'node:fs';
import path from 'node:path';

/**
 * Takes back the managed `enabled_providers: []` (managed-config.js), which keeps OpenCode without
 * any model until this plugin has loaded, and puts the person's or the repository's own list there.
 *
 * OpenCode replaces lists when it combines configurations, so the one it hands over is always the
 * managed one and their list has to be read again, from the same files in the same order. Simply
 * removing the managed value would enable providers somebody had excluded. Anything that fails here
 * throws: the list then stays empty, and a session without a model is the harmless outcome.
 */
export function restoreProviderList(config, { directory, worktree, home = process.env.HOME || '/home/agent', fsImpl = fs } = {}) {
  let own;
  for (const file of configFiles({ directory, worktree, home })) {
    let text;
    try { text = fsImpl.readFileSync(file, 'utf8'); } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) continue;
      throw error;
    }
    text = withValues(text, path.dirname(file), home, fsImpl);
    // Most files do not have it, and one this parser cannot read must not cost the session its model.
    if (!text.includes('enabled_providers')) continue;
    own = JSON.parse(withoutComments(text)).enabled_providers ?? own;
  }
  if (own === undefined) delete config.enabled_providers;
  else config.enabled_providers = own;
}

// Read from config/config.ts and config/paths.ts of the pinned version; the last one wins.
function configFiles({ directory, worktree, home }) {
  const both = (dir, name = 'opencode') => [path.join(dir, name + '.json'), path.join(dir, name + '.jsonc')];
  const upwards = [];
  for (let dir = directory; dir; dir = path.dirname(dir)) {
    upwards.push(dir);
    if (dir === worktree || dir === path.dirname(dir)) break;
  }
  const global = path.join(home, '.config', 'opencode');
  return [path.join(global, 'config.json'), ...both(global),
    ...upwards.toReversed().flatMap(dir => both(dir)),
    ...upwards.flatMap(dir => both(path.join(dir, '.opencode'))),
    ...both(path.join(home, '.opencode'))];
}

// {env:NAME} and {file:path}, as in config/variable.ts: in the whole text, before it is parsed.
function withValues(text, dir, home, fsImpl) {
  return text.replace(/\{env:([^}]+)\}/g, (_, name) => process.env[name] || '')
    .replace(/\{file:([^}]+)\}/g, (token, name, index, all) => {
      if (all.slice(all.lastIndexOf('\n', index - 1) + 1, index).trimStart().startsWith('//')) return token;
      const file = name.startsWith('~/') ? path.join(home, name.slice(2)) : path.resolve(dir, name);
      return JSON.stringify(fsImpl.readFileSync(file, 'utf8').trim()).slice(1, -1);
    });
}

// Strings are matched first, so that "https://" is not taken for a comment.
function withoutComments(text) {
  return text.replace(/^\uFEFF/, '')
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (match, string) => string ?? ' ')
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (match, string) => string ?? '');
}
