import fs from 'node:fs';
import path from 'node:path';
import { configFiles, parse, readText, withValues } from './config-files.mjs';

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
  for (const { file } of configFiles({ directory, worktree, home })) {
    let text = readText(file, fsImpl);
    if (text === undefined) continue;
    text = withValues(text, path.dirname(file), home, fsImpl);
    // Most files do not have it, and one this parser cannot read must not cost the session its model.
    if (!text.includes('enabled_providers')) continue;
    own = parse(text).enabled_providers ?? own;
  }
  if (own === undefined) delete config.enabled_providers;
  else config.enabled_providers = own;
}
