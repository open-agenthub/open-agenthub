'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { exists, isObject, keepAside, keepCopy, parsed, put, readConfig, readText, removeUnfinished, replaceUnreadable, WRITTEN } = require('./config-file');
const { builtinServers, convertMcp, externalizeValues, MANAGED_FLAG, mergeServers } = require('./mcp-config');
const { plain: plainText } = require('../common/mcp-entries');
const { allowlistPatterns, approvalsFile, mergeConfig, parseCommands, resolvePolicy } = require('./exec-policy');

/**
 * Sets what an OpenClaw session may do, before every start of the CLI, and asks OpenClaw whether it is so. With auto-approve
 * nothing is limited. Without it the configuration has only what comes from AgentHub and harmless choices of the person, and
 * code from elsewhere is set aside. session-context/gate.mjs keeps it that way while the CLI runs.
 */
const PLUGIN = 'agenthub-session-context';
const PLUGIN_FILE = path.join(__dirname, 'session-context', 'index.mjs');
const BUILTIN = ['agenthub_browser', 'agenthub_sessions', 'agenthub_files', 'agenthub_network'];
const FULL = 'openclaw.agenthub-full.json'; // the person's configuration, for a start with auto-approve
const ASIDE = '.agenthub-left-out';
const ENV_WRITTEN = '.env-limited'; // exactly what was left of .env
const CODE = ['extensions', 'npm', 'git', 'hooks'];
// Of an agent's own folder. Everything else there is set aside: settings, lists of models and folders with code.
const OF_AGENT = /^(?:auth-profiles\.json|auth-state\.json|openclaw-agent\.sqlite(?:-wal|-shm|-journal)?|sessions)$/;
// Never used by a session of the hub, or refused by gate.mjs. So the model is not offered them.
const NOT_OFFERED = ['browser', 'canvas', 'cron', 'dir_fetch', 'dir_list', 'file_fetch', 'file_write', 'gateway', 'message', 'node_inference', 'nodes', 'skill_workshop', 'tts'];
// Built-in plugins of OpenClaw start another agent CLI for these, as the engine of a model. What that one runs does not pass gate.mjs.
const ENGINES = ['claude-cli', 'google-gemini-cli'];
const NO_ENGINE = { command: '/bin/false' };
// Choices that start nothing and allow nothing. Everything else of the person waits in FULL.
const KEPT = ['auth', 'messages', 'meta', 'session', 'ui', 'update'];
const KEPT_OF_AGENTS = ['model', 'models', 'imageModel', 'thinkingDefault', 'reasoningDefault', 'verboseDefault', 'userTimezone', 'timeFormat', 'timeoutSeconds', 'contextTokens', 'compaction', 'contextPruning', 'bootstrapMaxChars', 'bootstrapTotalMaxChars', 'skipBootstrap'];

const pick = (from, names) => Object.fromEntries(names.filter(name => from?.[name] !== undefined).map(name => [name, from[name]]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** An empty folder of ours. The package.json ends npm's search for a project in the folders above. */
function serverFolder(env) {
  const folder = path.join(env.HOME, '.agenthub', 'servers');
  fs.rmSync(folder, { recursive: true, force: true });
  put(path.join(folder, 'package.json'), '{"private":true}\n');
  return folder;
}

/** Servers that are told a place relative to the project, which is not where they start. */
function relativeTo(servers, project) {
  const inProject = arg => { try { return !arg.startsWith('-') && !path.isAbsolute(arg) && fs.statSync(path.join(project, arg)).isFile(); } catch { return false; } };
  return Object.entries(servers).filter(([, server]) => server.cwd).map(([name, server]) => [name, (server.args ?? []).find(arg => /^\.\.?(?:\/|$)/.test(arg) || project && inProject(arg))]).filter(([, arg]) => arg);
}

/** Where gate.mjs lets the agent put temporary files. */
function temporaryFolders(env) {
  for (const dir of new Set(['/tmp', env.TMPDIR || '/tmp'])) try { fs.mkdirSync(path.join(dir, 'work'), { mode: 0o700 }); } catch { /* there already, or the agent is told when it writes */ }
}

/** The servers the session got from AgentHub, and no other. */
function mcpServers(env, free = false) {
  const document = env.AGENTHUB_MCP_CONFIG && exists(env.AGENTHUB_MCP_CONFIG) ? fs.readFileSync(env.AGENTHUB_MCP_CONFIG, 'utf8') : '';
  // Values of the person's servers are in the environment already, under the names this gives them (entrypoint.sh).
  const { servers } = externalizeValues(document ? convertMcp(document, BUILTIN, env) : {});
  // They start outside the project, so its settings for npm, uv or Python are not theirs. Not the library of skills, which takes
  // paths relative to the project.
  for (const [name, server] of Object.entries(servers)) if (!free && server.command && name !== 'skill-library') server.cwd = serverFolder(env);
  return Object.fromEntries(Object.entries({ ...servers, ...builtinServers(env) }).map(([name, entry]) => [name, { ...entry, [MANAGED_FLAG]: true }]));
}

/** Without values that OpenClaw could take for a command: "!…" and references to a secret that a program gives out. */
function plain(value) {
  if (Array.isArray(value)) return value.map(plain).filter(item => item !== undefined);
  if (isObject(value)) return value.source === 'exec' ? undefined : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]).filter(([, item]) => item !== undefined));
  return typeof value === 'string' && value.trimStart().startsWith('!') ? undefined : value;
}

/** What only takes away from an agent: lists of tools, and a folder to work in that does not decide anything itself. */
const narrower = tools => pick(tools, ['allow', 'alsoAllow', 'profile']);
const denied = tools => Array.isArray(tools?.deny) ? tools.deny.filter(name => typeof name === 'string') : [];
function folder(agent, stateDir, home) {
  if (typeof agent?.workspace !== 'string') return {};
  const at = path.resolve(agent.workspace.replace(/^~(?=\/|$)/, home));
  let real = at;
  try { real = fs.realpathSync(at); } catch { /* not there yet */ }
  const state = fs.realpathSync(stateDir), inside = path.relative(state, real);
  const outside = inside.startsWith('../') && !(state + '/').startsWith(real === '/' ? '/' : real + '/');
  return outside || /^workspace(?:-[^/]+)?$/.test(inside) ? { workspace: agent.workspace } : {};
}

/** Provider entries without what would start a program. */
function models(value) {
  if (!isObject(value)) return undefined;
  const providers = Object.fromEntries(Object.entries(isObject(value.providers) ? value.providers : {})
    .filter(([, provider]) => isObject(provider)).map(([id, provider]) => { const { localService, ...rest } = plain(provider); return [id, rest]; }));
  return { ...pick(value, ['mode']), providers };
}

/** Keys of providers that the person has put into the configuration. Not other variables. */
function keys(value) {
  const from = isObject(value?.vars) ? value.vars : value;
  const vars = Object.fromEntries(Object.entries(isObject(from) ? from : {}).filter(([name, text]) => /^[A-Z][A-Z0-9_]*_API_KEY$/.test(name) && typeof text === 'string'));
  return Object.keys(vars).length ? { env: { vars } } : {};
}

const OUR_PLUGIN = { load: { paths: [PLUGIN_FILE] }, entries: { [PLUGIN]: { enabled: true, hooks: { allowPromptInjection: true } } } };

function limited(config, policy, env, stateDir) {
  const list = Array.isArray(config.agents?.list) ? config.agents.list.filter(isObject).map(agent => ({ ...pick(agent, ['id', 'default', 'name', 'identity', ...KEPT_OF_AGENTS]), ...folder(agent, stateDir, env.HOME),
    ...(isObject(agent.tools) ? { tools: { ...narrower(agent.tools), ...(denied(agent.tools).length ? { deny: denied(agent.tools) } : {}) } } : {}) })) : undefined;
  const servers = mcpServers(env);
  const base = {
    ...pick(config, KEPT), ...(config.models ? { models: models(config.models) } : {}), ...keys(config.env),
    agents: { defaults: { ...pick(config.agents?.defaults, KEPT_OF_AGENTS), ...folder(config.agents?.defaults, stateDir, env.HOME),
      cliBackends: Object.fromEntries(ENGINES.map(id => [id, NO_ENGINE])) }, ...(list ? { list } : {}) },
    ...(Object.keys(servers).length ? { mcp: { servers } } : {}),
    plugins: OUR_PLUGIN,
    tools: { ...pick(config.tools, ['web']), ...narrower(config.tools), deny: [...new Set([...denied(config.tools), ...NOT_OFFERED])] }
  };
  return { config: mergeConfig(plain(base), policy, env), engine: chosenEngine(config), relative: relativeTo(servers, env.AGENTHUB_WORKDIR), servers: toolNames(Object.keys(servers)) };
}

/** An engine that the person has chosen for a model. OpenClaw itself only says "write EPIPE". */
function chosenEngine(config) {
  const { cliBackends, ...defaults } = isObject(config.agents?.defaults) ? config.agents.defaults : {};
  const text = JSON.stringify([defaults, config.agents?.list, config.models]);
  return ENGINES.find(id => text.includes(`"${id}"`) || text.includes(`"${id}/`));
}

/** OpenClaw's name for a server in the names of its tools (sanitizeServerName in 2026.7.1-2). */
function toolNames(names) {
  const used = new Set();
  return names.map(name => {
    const cleaned = name.trim().replace(/[^A-Za-z0-9_-]/g, '-') || 'mcp', base = (/^[A-Za-z]/.test(cleaned) ? cleaned : 'mcp-' + cleaned).slice(0, 30);
    let tools = base;
    for (let number = 2; used.has(tools.toLowerCase()); number++) tools = base.slice(0, 30 - `-${number}`.length) + `-${number}`;
    used.add(tools.toLowerCase());
    return { name, tools };
  });
}

/**
 * A command of the list by name runs only from the folders programs are in, and not from a project that has one of the same
 * name. Folders the agent can write to do not count; a person who wants a program there lists its whole path.
 */
function programs(env) {
  const own = [env.HOME, '/workspace', '/tmp', env.AGENTHUB_WORKDIR, env.TMPDIR].filter(Boolean).map(dir => path.resolve(dir));
  const folders = [...new Set(String(env.PATH || '').split(':').filter(dir => path.isAbsolute(dir)).map(dir => path.resolve(dir)).flatMap(dir => { try { return [dir, fs.realpathSync(dir)]; } catch { return []; } }))]
    .filter(dir => !own.some(one => dir === one || dir.startsWith(one + '/')));
  // Where mergeConfig sends OpenClaw first: our git, which adds the commit trailer.
  if (env.AGENTHUB_COMMIT_TRAILER === '1') folders.unshift(path.resolve(__dirname, '..', 'common', 'git-tools'));
  const patterns = allowlistPatterns(parseCommands(env.AGENTHUB_ALLOWED_COMMANDS)).flatMap(pattern => pattern.startsWith('**/') ? folders.map(dir => `${dir}/${pattern.slice(3)}`) : [pattern]);
  const { behind, refused } = behindLinks(patterns, folders, own);
  return { patterns: [...new Set([...patterns, ...behind])], refused };
}

const names = dir => { try { return fs.readdirSync(dir).sort(); } catch { return []; } };
const realFile = file => { try { const real = fs.realpathSync(file); return fs.statSync(real).isFile() ? real : undefined; } catch { return undefined; } };

const realFolder = dir => { try { return fs.realpathSync(dir); } catch { return dir; } };
/** The file is this name itself, and no link but perhaps the folder it is in. */
const isItself = (file, real) => path.join(realFolder(path.dirname(file)), path.basename(file)) === real;
/** python, python3 and python3.11 */
const withoutVersion = file => path.basename(file).replace(/-?[\d.]+$/, '');

/**
 * OpenClaw compares the file that runs, and npm and python3 are links to one with another name. So that file is listed
 * too. Not where a name that is not on the list leads to it as well: with one file for many programs, as in busybox, one name
 * would allow all of them. That also refuses awk, whose other names do the same: nothing tells the two cases apart.
 */
function behindLinks(patterns, folders, own) {
  const behind = [], refused = [], listed = new Set(patterns);
  // The first one in PATH is the one that runs, so a later one of the same name is not worth a word.
  const comesLater = file => folders.includes(path.dirname(file)) && folders.map(dir => path.join(dir, path.basename(file))).find(one => listed.has(one) && realFile(one)) !== file;
  let all;
  for (const pattern of patterns) {
    const real = path.isAbsolute(pattern) ? realFile(pattern) : undefined;
    if (!real || listed.has(real)) continue;
    const no = own.some(dir => real.startsWith(realFolder(dir) + '/')) || /[*?[\]{}]/.test(real);
    all ??= folders.flatMap(dir => names(dir).map(name => path.join(dir, name))).map(file => [file, realFile(file)]);
    const anotherProgram = ([file, target]) => target === real && !listed.has(file) && withoutVersion(file) !== withoutVersion(pattern);
    if (no || !isItself(pattern, real) && all.some(anotherProgram)) { if (!comesLater(pattern)) refused.push([pattern, real]); }
    else behind.push(real);
  }
  return { behind, refused };
}
const isFolder = file => fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory() === true;

/** What OpenClaw loads plugins and hooks from. */
function codePlaces(stateDir) {
  const workspaces = names(stateDir).filter(name => /^workspace(?:-.+)?$/.test(name));
  return [...CODE,
    // OpenClaw keeps its own notes about a workspace in the first two, and makes them again at every start.
    ...workspaces.flatMap(name => [...names(path.join(stateDir, name, '.openclaw')).filter(file => !['workspace-state.json', 'attachments'].includes(file)).map(file => `${name}/.openclaw/${file}`), `${name}/hooks`]),
    ...names(path.join(stateDir, 'agents')).flatMap(id => names(path.join(stateDir, 'agents', id, 'agent')).filter(name => !OF_AGENT.test(name)).map(name => `agents/${id}/agent/${name}`))
  ].filter(place => exists(path.join(stateDir, place)));
}

const canList = dir => { try { fs.readdirSync(dir); return true; } catch { return false; } };

/** Moves what is in `from` to `to`, folder by folder. What is there already stays, and its name goes into `left`. */
function moveInto(from, to, left = [], spare = false) {
  if (!exists(to)) { fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 }); fs.renameSync(from, to); return left; }
  if (isFolder(from) && isFolder(to) && canList(from)) {
    for (const name of names(from)) moveInto(path.join(from, name), path.join(to, name), left, spare);
    if (!names(from).length) fs.rmdirSync(from);
  } else if (spare) {
    let number = 2;
    while (exists(`${to}.${number}`)) number++;
    fs.renameSync(from, `${to}.${number}`);
  } else left.push(path.basename(from));
  return left;
}

function setAside(stateDir) {
  for (const place of codePlaces(stateDir)) moveInto(path.join(stateDir, place), path.join(stateDir, ASIDE, place), [], true);
}

/** The names of the plugins and hooks that are set aside, also by an earlier start: the entrypoint comes before the terminal. */
function asideNames(stateDir) {
  const aside = path.join(stateDir, ASIDE);
  const inside = ['extensions', 'hooks', ...names(aside).filter(name => name.startsWith('workspace')).flatMap(name => [`${name}/.openclaw/extensions`, `${name}/hooks`]),
    ...names(path.join(aside, 'agents')).map(id => `agents/${id}/agent/extensions`)];
  return [...new Set(inside.flatMap(folder => names(path.join(aside, folder))))].filter(name => !name.startsWith('.'));
}

const VARIABLE = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/;
// What reads .env next ends a line at each of these, and not only at \n. One \r before the \n belongs to it.
const oneLine = line => !/[\r\u2028\u2029]/.test(line.replace(/\r$/, ''));
// No backslash in quotes: it can hide the closing one.
const harmless = text => text.split('\n').filter(line => oneLine(line) && /^[ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]*_API_KEY[ \t]*=[ \t]*(?:"[^"\\$]*"|'[^'\\$]*'|[^\s"'`$]*)[ \t]*\r?$/.test(line));

const WHOLE = /^[ \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*[ \t]*=[ \t]*(?:"(?:[^"\\]|\\.)*"[ \t]*(?:#.*)?|'[^']*'[ \t]*(?:#.*)?|`[^`]*`[ \t]*(?:#.*)?|[^\s"'`].*)?\r?$/;
const isWhole = line => oneLine(line) && WHOLE.test(line);

/** Where the lines are that are a whole assignment. A value over several lines is left out with all of them, and `odd` is told of each other line. */
function assignmentsAt(lines, odd = () => {}) {
  const out = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (isWhole(line)) { out.push(index); continue; }
    if (line.trim()) odd(line);
    const quote = VARIABLE.test(line) && /=[ \t]*(["'`])/.exec(line)?.[1], end = quote ? lines.findIndex((other, at) => at > index && new RegExp(`(?:^|[^\\\\])${quote}`).test(other)) : -1;
    if (end > 0) index = end;
  }
  return out;
}
const assignments = (text, odd) => { const lines = text.split('\n'); return assignmentsAt(lines, odd).map(index => lines[index]).join('\n'); };

/** What is in .env now, for mergeVariables. If it has more than whole assignments, all of it is kept as .env.replaced: somebody wrote that. */
function changedVariables(file, text, whole) {
  let more = false;
  const out = assignments(text, () => { more = true; });
  // The same text: a start ended before this file got its turn.
  if (more && text !== whole) keepCopy(file, 'replaced');
  return out;
}

/**
 * mergeVariables for `file`. If `whole` has lines this does not understand, the merge can be wrong about them. Then the text as it
 * was is kept as .env.replaced before, unless all of it is in the new one.
 */
function mergedVariables(file, whole, written, now) {
  const merged = mergeVariables(whole, written, changedVariables(file, now, whole));
  let unsure = false;
  assignmentsAt(whole.split('\n'), line => { unsure ||= !line.trimStart().startsWith('#'); });
  if (unsure && !merged.includes(whole)) keepCopy(file, 'replaced', whole);
  return merged;
}

/** The person's file, with what was changed, added or taken out since only `written` of it was there. */
function mergeVariables(whole, written, now) {
  const nameOf = line => VARIABLE.exec(line)[1], byName = text => new Map(assignments(text).split('\n').filter(Boolean).map(line => [nameOf(line), line]));
  const before = byName(written), after = byName(now), changed = [...new Set([...before.keys(), ...after.keys()])].filter(name => before.get(name) !== after.get(name));
  const lines = whole.trim() ? whole.replace(/\n*$/, '').split('\n') : [];
  for (const name of changed) {
    const at = assignmentsAt(lines).filter(index => nameOf(lines[index]) === name);
    // One line for a name, where its last one was: that is the one that counted.
    if (after.has(name)) { if (at.length) lines[at.pop()] = after.get(name); else lines.push(after.get(name)); }
    for (const index of at.reverse()) lines.splice(index, 1);
  }
  return lines.join('\n') + '\n';
}

const isOther = file => exists(file) && !fs.lstatSync(file).isFile(); // a link or a folder

/** One of the two files of .env that are set aside, or undefined. One that cannot be read is kept next to .env. */
function asideText(stateDir, name) {
  const file = path.join(stateDir, ASIDE, name), text = readText(file);
  if (text === null) keepAside(file, 'unreadable', path.join(stateDir, name));
  return text ?? undefined;
}

/** ~/.openclaw/.env keeps only keys of providers. */
function limitVariables(stateDir) {
  const file = path.join(stateDir, '.env'), aside = path.join(stateDir, ASIDE, '.env'), written = path.join(stateDir, ASIDE, ENV_WRITTEN);
  if (isOther(file) && !exists(aside)) { moveInto(file, aside); return; }
  const text = readText(file);
  if (text === undefined) return;
  if (text === null) {
    // Go on with what was there last.
    const last = asideText(stateDir, ENV_WRITTEN) ?? (whole => whole === undefined ? undefined : harmless(assignments(whole)).join('\n') + '\n')(asideText(stateDir, '.env'));
    if (last === undefined) keepAside(file, 'unreadable');
    else replaceUnreadable(file, () => { put(written, last); put(file, last); });
    return;
  }
  const kept = harmless(assignments(text)).join('\n');
  if (text.trim() === kept.trim()) return;
  // Set aside already: then this is its harmless part with something added, and both become one. The file itself comes last.
  // Without what was written nothing counts as deleted.
  const whole = asideText(stateDir, '.env');
  if (whole !== undefined) { put(aside, mergedVariables(file, whole, asideText(stateDir, ENV_WRITTEN) ?? '', text)); put(written, kept + '\n'); }
  else { put(written, kept + '\n'); put(aside, text); }
  put(file, kept ? kept + '\n' : '');
}

/** Without what AgentHub writes at every start from the settings of today. Taken from an earlier start it would come back later. */
function ofPerson(config) {
  const out = structuredClone(config), drop = (from, key) => { if (isObject(from?.[key]) && !Object.keys(from[key]).length) delete from[key]; };
  if (isObject(out.mcp?.servers)) {
    for (const [name, entry] of Object.entries(out.mcp.servers)) if (entry?.[MANAGED_FLAG] === true) delete out.mcp.servers[name];
    drop(out.mcp, 'servers'); drop(out, 'mcp');
  }
  if (isObject(out.plugins)) {
    if (isObject(out.plugins.entries)) { delete out.plugins.entries[PLUGIN]; drop(out.plugins, 'entries'); }
    for (const list of ['allow', 'deny']) if (Array.isArray(out.plugins[list])) out.plugins[list] = out.plugins[list].filter(id => id !== PLUGIN);
    if (Array.isArray(out.plugins.load?.paths)) {
      out.plugins.load.paths = out.plugins.load.paths.filter(file => !String(file).endsWith('/openclaw/session-context/index.mjs'));
      if (!out.plugins.load.paths.length) delete out.plugins.load.paths;
      drop(out.plugins, 'load');
    }
    drop(out, 'plugins');
  }
  if (isObject(out.tools)) { delete out.tools.exec; drop(out, 'tools'); }
  if (isObject(out.agents?.defaults?.cliBackends)) {
    for (const id of ENGINES) if (same(out.agents.defaults.cliBackends[id], NO_ENGINE)) delete out.agents.defaults.cliBackends[id];
    drop(out.agents.defaults, 'cliBackends'); drop(out.agents, 'defaults'); drop(out, 'agents');
  }
  return out;
}

/**
 * `whole` with every change between `before` and `now`, deep into objects. A list of names keeps what only `whole` had, and
 * agents are found by their id. Anywhere else the changed value wins, and `lost` is called if `whole` had another one.
 */
function mergeChanges(whole, before, now, lost) {
  if (same(before, now)) return whole;
  if (isObject(whole) && isObject(now)) {
    const out = { ...whole }, was = isObject(before) ? before : {};
    for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (same(was[key], now[key])) continue;
      const merged = mergeChanges(whole[key], was[key], now[key], lost);
      if (merged === undefined) delete out[key]; else out[key] = merged;
    }
    return out;
  }
  if (Array.isArray(whole) && Array.isArray(now)) {
    const had = Array.isArray(before) ? before : [], withId = list => list.every(item => isObject(item) && typeof item.id === 'string') && new Set(list.map(item => item.id)).size === list.length;
    if ([...whole, ...now].every(item => typeof item === 'string')) return [...new Set([...whole.filter(item => now.includes(item) || !had.includes(item)), ...now.filter(item => !had.includes(item))])];
    if ([whole, had, now].every(withId)) {
      const of = (list, id) => list.find(item => item.id === id), gone = whole.filter(item => !of(now, item.id));
      for (const item of gone) if (of(had, item.id) && !same(of(had, item.id), item)) lost();
      return [...now.map(item => mergeChanges(of(whole, item.id), of(had, item.id), item, lost)), ...gone.filter(item => !of(had, item.id))];
    }
  }
  if (whole !== undefined && !same(whole, before) && !same(whole, now)) lost();
  return now;
}

/** The configuration of the person, with what was changed while only the limited one was there. */
function wholeConfig(stateDir, configPath) {
  const now = readConfig(configPath), full = path.join(stateDir, FULL), written = parsed(path.join(stateDir, WRITTEN));
  if (!exists(full)) return ofPerson(now);
  const saved = parsed(full);
  if (!saved) { keepAside(full, 'unreadable'); return ofPerson(now); }
  // Nothing to compare with: what is there now cannot be told from a deletion.
  if (!written) { for (const file of [configPath, path.join(stateDir, WRITTEN)]) if (exists(file)) keepAside(file, 'unreadable'); return ofPerson(saved); }
  let conflict = false;
  const whole = mergeChanges(ofPerson(saved), ofPerson(written), ofPerson(now), () => { conflict = true; });
  if (conflict) keepCopy(full, 'replaced');
  return whole;
}

/** Returns the names of what could not go back because something is in its place. */
function bringBack(stateDir) {
  const aside = path.join(stateDir, ASIDE);
  if (!isFolder(aside)) return [];
  const file = path.join(stateDir, '.env'), variables = path.join(aside, '.env');
  if (exists(variables) && !isOther(variables) && !isOther(file)) {
    const whole = asideText(stateDir, '.env'), now = readText(file), last = asideText(stateDir, ENV_WRITTEN) ?? '';
    if (whole !== undefined) {
      if (now === null) replaceUnreadable(file, () => put(file, whole));
      else put(file, mergedVariables(file, whole, last, now ?? ''));
      fs.rmSync(variables);
    }
  }
  fs.rmSync(path.join(aside, ENV_WRITTEN), { recursive: true, force: true });
  return moveInto(aside, stateDir);
}

/** Files that could not be read, or whose value gave way to a later one. */
const keptFiles = stateDir => names(stateDir).filter(name => /^(?:openclaw\..*|\.env(?:-limited)?)\.(?:unreadable|replaced)(?:\.\d+)?$/.test(name));

/** What is different in what OpenClaw says, or ''. */
function difference(answer, policy, wanted) {
  const agents = Object.fromEntries(Object.entries(answer?.file?.agents ?? {}).map(([id, agent]) => [id, { ...agent, allowlist: agent?.allowlist?.map(({ pattern, id: _id, lastUsedAt, lastUsedCommand, lastResolvedPath, ...more }) => ({ pattern, ...more })) }]));
  if (!same(answer?.file?.defaults, wanted.defaults)) return 'the rules in general';
  if (!same(agents, wanted.agents)) return 'the list of commands';
  const scopes = answer.effectivePolicy?.scopes;
  if (!Array.isArray(scopes) || !scopes.length) return 'the rules in effect';
  return scopes.every(scope => scope.security?.effective === policy.security && scope.ask?.effective === policy.ask && scope.askFallback?.effective === policy.askFallback) ? '' : 'the rules in effect';
}

/** Writes the files. Without a word to OpenClaw, so that this can come before its first start. */
function limit(env = process.env) {
  const stateDir = env.OPENCLAW_STATE_DIR || path.join(env.HOME, '.openclaw'), configPath = env.OPENCLAW_CONFIG_PATH || path.join(stateDir, 'openclaw.json');
  if (fs.lstatSync(stateDir).isSymbolicLink()) throw new Error('the folder of OpenClaw is a link');
  for (const dir of [stateDir, path.join(stateDir, ASIDE)]) removeUnfinished(dir);
  const policy = resolvePolicy(env), free = policy.security === 'full';
  const { patterns, refused } = free ? { patterns: [], refused: [] } : programs(env);
  const approvals = approvalsFile(policy, patterns, env.AGENTHUB_OPENCLAW_AGENT_ID || 'main');
  const full = path.join(stateDir, FULL), written = path.join(stateDir, WRITTEN), whole = wholeConfig(stateDir, configPath);
  let engine, leftOut = [], notBack = [], relative = [], servers = [];
  if (free) {
    notBack = bringBack(stateDir);
    const plugins = { ...whole.plugins, load: { ...whole.plugins?.load, paths: [PLUGIN_FILE, ...(whole.plugins?.load?.paths ?? [])] }, entries: { ...whole.plugins?.entries, ...OUR_PLUGIN.entries },
      ...(whole.plugins?.allow?.length ? { allow: [...whole.plugins.allow, PLUGIN] } : {}) };
    put(configPath, JSON.stringify(mergeConfig(mergeServers({ ...whole, plugins }, mcpServers(env, true)), policy, env), null, 2) + '\n');
    for (const file of [full, written]) fs.rmSync(file, { recursive: true, force: true });
  } else {
    setAside(stateDir);
    leftOut = asideNames(stateDir);
    limitVariables(stateDir);
    const made = limited(whole, policy, env, stateDir), text = JSON.stringify(made.config, null, 2) + '\n';
    ({ engine, relative, servers } = made);
    temporaryFolders(env);
    // A start can end in between. Then the next one finds the same changes once more, or none. The first time the person's own is
    // still in its place, and nothing may be compared with a file that is not there yet.
    const steps = [() => put(full, JSON.stringify(whole, null, 2) + '\n'), () => put(written, text)];
    for (const step of exists(full) ? steps : steps.reverse()) step();
    put(configPath, text);
  }
  put(path.join(stateDir, 'exec-approvals.json'), JSON.stringify(approvals, null, 2) + '\n');
  const config = parsed(configPath), workspaces = [config.agents?.defaults, ...Array.isArray(config.agents?.list) ? config.agents.list : []].map(agent => agent?.workspace).filter(Boolean).map(dir => path.resolve(dir.replace(/^~(?=\/|$)/, env.HOME)));
  return { approvals, engine, free, kept: keptFiles(stateDir), leftOut, notBack, policy, refused, relative, servers, workspaces };
}

/** Returns { rules, leftOut }: what gate.mjs holds on to, and the names of what was set aside. Throws if it is not as it should be. */
function apply(env = process.env, { run = spawnSync } = {}) {
  const { approvals, engine, free, kept, leftOut, notBack, policy, refused, relative, servers, workspaces } = limit(env);
  const ask = args => {
    const result = run('openclaw', args, { env, encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error(`openclaw ${args.slice(0, 2).join(' ')} ended with ${result.error?.code ?? 'code ' + result.status}`);
    try { return JSON.parse(result.stdout); } catch { throw new Error(`openclaw ${args.slice(0, 2).join(' ')} gave no JSON`); }
  };
  const different = difference(ask(['approvals', 'get', '--json']), policy, approvals);
  if (different) throw new Error('OpenClaw has something else than was set: ' + different);
  const plugins = ask(['plugins', 'list', '--json']).plugins;
  const ours = Array.isArray(plugins) && plugins.find(plugin => plugin.id === PLUGIN);
  if (!ours || !ours.enabled || ours.status !== 'loaded' || path.resolve(String(ours.source)) !== PLUGIN_FILE) throw new Error('the plugin of AgentHub is not loaded');
  const foreign = free ? [] : plugins.filter(plugin => plugin !== ours && plugin.origin !== 'bundled');
  if (foreign.length) throw new Error(`a plugin from elsewhere would be loaded: ${foreign.map(plugin => shown(plugin.id)).join(', ')}. It can be in the folder an agent is set to work in`);
  const engines = free ? [] : plugins.flatMap(plugin => [...plugin.cliBackendIds ?? [], ...plugin.agentHarnessIds ?? []]).filter(id => !ENGINES.includes(id));
  if (engines.length) throw new Error(`OpenClaw would start another agent for some models: ${engines.map(shown).join(', ')}`);
  return { rules: free ? null : { approvals: { defaults: approvals.defaults, agents: approvals.agents }, servers, workspaces }, engine, kept, leftOut, notBack, refused, relative };
}

const shown = name => String(name).replace(/[^\w.@-]/g, '').slice(0, 60);
function tell(leftOut, notBack = []) {
  if (notBack.length) console.error(`[openclaw] Auto-approve is on, and plugins and hooks of your own are back. Not these, because something with the same name is there: ${notBack.map(shown).slice(0, 20).join(', ')}. They are in ~/.openclaw/${ASIDE}.`);
  if (leftOut.length) console.error(`[openclaw] Without auto-approve, plugins and hooks of your own are not loaded: ${leftOut.map(shown).slice(0, 20).join(', ')}. They are kept.`);
}

if (require.main === module) {
  try {
    // In the entrypoint. The person hears of it at the start of the CLI.
    if (process.argv[2] === 'limit') limit();
    else {
      const { rules, engine, kept, leftOut, notBack, refused, relative } = apply();
      tell(leftOut, notBack);
      if (kept.length) console.error(`[openclaw] A configuration could not be read, or had a value that was changed later. It is kept in ~/.openclaw: ${kept.map(shown).slice(0, 10).join(', ')}${kept.length > 10 ? ` and ${kept.length - 10} more` : ''}. Delete it if you do not need it.`);
      for (const [name, arg] of relative) console.error(`[openclaw] The MCP server ${shown(name)} starts in an empty folder without auto-approve. Give a full path instead of "${plainText(arg, 80)}".`);
      for (const [link, file] of refused) console.error(`[openclaw] "${plainText(link, 120)}" does not run with the list: it leads to a file that the agent can change, or that other programs use too. To allow it with all its names, list ${plainText(file, 120)}.`);
      if (engine) console.error(`[openclaw] A model is set to run in another agent (${engine}). Without auto-approve that one does not start. Choose another model.`);
      const names = parseCommands(process.env.AGENTHUB_ALLOWED_COMMANDS).length;
      console.error(rules ? `[openclaw] Without auto-approve: only commands on the list of this session run (${names}). Change the list in Edit session.` : '[openclaw] Auto-approve is on: OpenClaw runs commands without asking.');
      process.stdout.write(rules ? JSON.stringify(rules) : '');
    }
  } catch (error) {
    console.error(`[openclaw] OpenClaw does not start: what this session may do could not be set. ${error.message}.`);
    process.exit(1);
  }
}

module.exports = { apply, behindLinks, bringBack, difference, limit, limited, programs, put, setAside, toolNames };
