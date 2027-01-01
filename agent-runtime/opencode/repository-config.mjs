import fs from 'node:fs';
import path from 'node:path';
import { isInteractive } from '../common/turn-notify-hook.mjs';
import { configFiles, includedFiles, parse, readText, withValues } from './config-files.mjs';

const HOME = () => process.env.HOME || '/home/agent';
// As in common/secret-mask.js: a shorter value is found in ordinary text.
const MIN_LENGTH = 8;

/**
 * Which server a session's model requests go to is decided by the instance and the person. OpenCode combines the
 * `provider` blocks of all files key by key, and the right address differs per provider, so it cannot be set here; only
 * the blocks of the person's files count, which hold a chosen endpoint. A model of a provider that is gone goes with it:
 * the session would otherwise start with one that does not exist.
 *
 * What else a repository's file can name an address for stays, unless its text holds a credential of this session.
 * That is a filter: it does not find a value that is encoded in a way it does not know. A local server is a command and
 * is not looked at, like a hook.
 *
 * On a failure nothing that has an address is left, and the error keeps the session without a model.
 */
export function withoutRepositoryProviders(config, { directory, worktree, home = HOME(), env = process.env, fsImpl = fs,
  write = text => process.stderr.write(text) } = {}) {
  try {
    const files = readFiles({ directory, worktree, home, fsImpl });
    const person = files.filter(file => !file.repository)
      .map(({ file, text }) => parse(withValues(text, path.dirname(file), home, fsImpl))).reduce(merge, {});
    const gone = withoutProviders(config, person, signedIn(env, fsImpl));
    withoutCredentials(config, sessionServers(env, fsImpl), [...credentials(env, home, fsImpl),
      ...foreignFiles(files, { directory, worktree, home, env, fsImpl })]);
    return { fromList: target => fromList(target, gone) };
  } catch (error) {
    for (const key of ['provider', 'mcp', 'instructions', 'skills', 'references', 'reference']) delete config[key];
    const reason = 'AgentHub could not check the OpenCode configuration of this folder, so the session has no model: ' + error.message;
    // `opencode run` itself only says "Unexpected server error". An interactive session has the reason in OpenCode's log;
    // here it would be drawn over the screen, as in limit-notice.mjs.
    if (!isInteractive(env)) write('\n[agenthub] ' + reason + '\n');
    throw new Error(reason);
  }
}

function readFiles({ directory, worktree, home, fsImpl }) {
  return configFiles({ directory, worktree, home })
    .map(entry => ({ ...entry, text: readText(entry.file, fsImpl) })).filter(entry => entry.text !== undefined);
}

function withoutProviders(config, person, known) {
  const own = person.provider ?? {};
  // A provider OpenCode knows itself still works with a login, only without the repository's changes to it.
  const gone = new Set(Object.keys(config.provider ?? {}).filter(id => !Object.hasOwn(own, id) && !known.has(id)));
  config.provider = own;
  const isGone = model => typeof model === 'string' && gone.has(model.split('/')[0]);
  for (const key of ['model', 'small_model']) {
    if (!isGone(config[key])) continue;
    if (person[key] === undefined) delete config[key];
    else config[key] = person[key];
  }
  for (const group of ['agent', 'mode', 'command']) {
    for (const entry of Object.values(config[group] ?? {})) if (isGone(entry?.model)) delete entry.model;
  }
  return gone;
}

// A list that names only providers that are gone would leave none at all.
function fromList(config, gone) {
  const list = config.enabled_providers;
  if (!Array.isArray(list) || !list.some(id => gone.has(id))) return;
  const rest = list.filter(id => !gone.has(id));
  if (rest.length) config.enabled_providers = rest;
  else delete config.enabled_providers;
}

function withoutCredentials(config, servers, values) {
  const needles = [...new Set(values.filter(value => value.trim().length >= MIN_LENGTH)
    .flatMap(value => [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]))];
  const clean = entry => !texts(entry).some(text => needles.some(needle => text.includes(needle)));
  for (const [name, entry] of Object.entries(config.mcp ?? {})) {
    if (entry?.type !== 'local' && !servers.has(name) && !clean(entry)) delete config.mcp[name];
  }
  if (Array.isArray(config.instructions)) config.instructions = config.instructions.filter(clean);
  if (Array.isArray(config.skills?.urls)) config.skills.urls = config.skills.urls.filter(clean);
  for (const key of ['references', 'reference']) {
    for (const [name, entry] of Object.entries(config[key] ?? {})) if (!clean(entry)) delete config[key][name];
  }
}

function texts(value) {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.entries(value).flatMap(([key, item]) => [key, ...texts(item)]) : [];
}

// The session's own servers may use its credentials; session-servers.mjs has put them back whole.
function sessionServers(env, fsImpl) {
  const text = env.AGENTHUB_OPENCODE_CONFIG && readText(env.AGENTHUB_OPENCODE_CONFIG, fsImpl);
  return new Set(Object.keys((text && JSON.parse(text).mcp) || {}));
}

function signedIn(env, fsImpl) {
  const text = env.OPENCODE_AUTH_FILE && readText(env.OPENCODE_AUTH_FILE, fsImpl);
  return new Set([...Object.keys(text ? JSON.parse(text) : {}), ...(env.OPENCODE_API_KEY ? ['opencode', 'opencode-go'] : [])]);
}

function credentials(env, home, fsImpl) {
  const values = [env.AGENTHUB_CALLBACK_TOKEN, env.OPENCODE_API_KEY, env.AGENTHUB_MODEL_API_KEY].filter(Boolean);
  const add = text => {
    let data;
    try { data = JSON.parse(text); } catch {}
    if (data && typeof data === 'object') values.push(...tokens(data));
    else values.push(...text.split('\n').flatMap(line => [line.trim(), ...password(line)]));
  };
  const root = env.AGENTHUB_MOUNTED_SECRETS || '/secrets';
  const mounted = ['creds', 'opencode', 'gitcreds'].flatMap(name => {
    try { return fsImpl.readdirSync(path.join(root, name)).filter(file => !file.startsWith('.')).map(file => path.join(root, name, file)); } catch { return []; }
  });
  for (const file of [env.OPENCODE_AUTH_FILE, path.join(home, '.git-credentials'), ...mounted].filter(Boolean)) {
    const text = readText(file, fsImpl);
    if (text) add(text);
  }
  return values;
}

// An address or a user name in such a file is no credential, and can be in an ordinary entry as well.
function tokens(data) {
  return Object.entries(data).flatMap(([key, item]) => item && typeof item === 'object' ? tokens(item)
    : typeof item === 'string' && /key|token|access|refresh|secret|password/i.test(key) && !/^[A-Z_][A-Z0-9_]*$/.test(item) ? [item] : []);
}

function password(line) {
  try { return [decodeURIComponent(new URL(line.trim()).password)]; } catch { return []; }
}

// What a repository's file takes in from outside its own folder. The person's secrets are meant to be used like this.
// Without Git, OpenCode names "/" as the worktree; the start folder is the repository then.
function foreignFiles(files, { directory, worktree, home, env, fsImpl }) {
  const real = file => { try { return fsImpl.realpathSync(file); } catch { return path.resolve(file); } };
  const allowed = [directory, worktree, env.AGENTHUB_SECRETS_DIR, path.join(home, '.secrets')].filter(Boolean).map(real);
  const inside = file => allowed.some(dir => dir !== '/' && (real(file) + path.sep).startsWith(dir + path.sep));
  return files.filter(file => file.repository)
    .flatMap(({ file, text }) => includedFiles(text, path.dirname(file), home)).filter(file => !inside(file))
    .map(file => (readText(file, fsImpl) ?? '').trim());
}

function merge(target, source) {
  const plain = value => value && typeof value === 'object' && !Array.isArray(value);
  const out = { ...target };
  for (const [key, value] of Object.entries(source)) out[key] = plain(value) && plain(out[key]) ? merge(out[key], value) : value;
  return out;
}

/** The names for the pod's log. The plugin itself cannot write there: an interactive session draws over its output. */
export function providersLeftOut({ directory, worktree = directory, home = HOME(), fsImpl = fs }) {
  const names = new Set();
  for (const { text } of readFiles({ directory, worktree, home, fsImpl }).filter(file => file.repository)) {
    try { Object.keys(parse(text).provider ?? {}).forEach(name => names.add(name)); } catch {}
  }
  return [...names].map(name => name.replace(/[^\w.@/-]/g, '?').slice(0, 64));
}
