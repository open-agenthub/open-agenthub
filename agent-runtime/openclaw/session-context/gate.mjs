import fs from 'node:fs';
import path from 'node:path';

// Which tool calls OpenClaw may make in a session whose commands are limited (session-rules.js).

// Read only, or nothing but OpenClaw's own conversations. A tool that is on no list is refused.
const PASS = new Set(['agents_list', 'create_goal', 'get_goal', 'update_goal', 'image', 'memory_get', 'memory_search', 'pdf', 'process', 'read', 'session_status',
  'sessions_history', 'sessions_list', 'sessions_send', 'sessions_spawn', 'sessions_yield', 'subagents', 'web_fetch', 'web_search', 'x_search']);
// What a tool is asked to write to.
const WRITES = {
  write: params => [params.path ?? params.file_path ?? params.filePath],
  edit: params => [params.path ?? params.file_path ?? params.filePath],
  apply_patch: params => patched(params.input ?? params.patch)
};

// Arguments of our own servers that name a file. `write` is checked; `read` is only sent to the session's Files or the library.
// An argument that looks like one and is not here is refused, and openclaw-session-rules.test.js finds it before.
export const FILE_ARGUMENTS = {
  'skill-library': { get_skill: { out_dir: 'write' }, upload_skill: { path: 'read' } },
  agenthub_files: { upload_file: { path: 'read' }, present_file: { path: 'read' } },
  agenthub_browser: { browser_upload: { path: 'read' } },
  // In the helper container, not in this pod.
  agenthub_sessions: { container_run: { mountPath: 'elsewhere' } },
  agenthub_network: {}
};
export const looksLikeFile = name => /(?:^|[_-])(?:path|dir|directory|folder|file|filename|destination|dest|output|out)$/i.test(name.replace(/([a-z])([A-Z])/g, '$1_$2'));

/** Every argument with a name like a file's, however deep. */
function* fileArguments(value, name = '') {
  if (Array.isArray(value)) for (const item of value) yield* fileArguments(item, name);
  else if (value !== null && typeof value === 'object') for (const [key, item] of Object.entries(value)) yield* fileArguments(item, key);
  else if (name && looksLikeFile(name)) yield [name, value];
}

function patched(text) {
  if (typeof text !== 'string') return [];
  // Lines as OpenClaw has them: only \n ends one, and every kind of space before the stars is dropped. It keeps a second space before the path.
  const files = text.split(/\r?\n/).flatMap(line => {
    const name = /^\*\*\*[ \t]*(?:Add File|Update File|Delete File|Move to):(.*)$/is.exec(line.trim())?.[1];
    return name === undefined ? [] : [...new Set([name.replace(/^ /, ''), name.trim()])];
  });
  // A patch this does not understand could still be one for OpenClaw.
  return files.length ? files : [undefined];
}

/**
 * The file that is really written: links are followed, also one that points to a file that does not exist yet. With `shorten`,
 * ".." is taken away with the name before it, without a look at whether that is a link.
 */
export function realTarget(file, cwd, home, shorten = false) {
  if (typeof file !== 'string' || !file || /[\0-\x1f\x7f-\x9f]/.test(file)) return null;
  let rest = file.replace(/^@/, '');
  // OpenClaw reads these as another path than they are: an address, "~x" as "~/x", and every kind of space as a plain one.
  if (/^[a-z][a-z0-9+.-]*:/i.test(rest) || /^~[^/]/.test(rest) || /[\u00a0\u1680\u2000-\u200f\u2028-\u202f\u205f\u2060\u3000\ufeff]/.test(rest)) return null;
  if (rest === '~' || rest.startsWith('~/')) rest = path.join(home, rest.slice(1));
  const whole = path.isAbsolute(rest) ? rest : cwd + '/' + rest;
  let parts = (shorten ? path.normalize(whole) : whole).split('/').filter(part => part && part !== '.'), at = '/';
  for (let links = 0; parts.length;) {
    const part = parts.shift();
    if (part === '..') { at = path.dirname(at); continue; }
    const next = path.join(at, part);
    const stat = fs.lstatSync(next, { throwIfNoEntry: false });
    if (!stat?.isSymbolicLink()) { at = next; continue; }
    if (++links > 40) return null;
    const to = fs.readlinkSync(next);
    if (path.isAbsolute(to)) at = '/';
    parts = [...to.split('/').filter(piece => piece && piece !== '.'), ...parts];
  }
  return at;
}

const real = file => { try { return fs.realpathSync(file); } catch { return path.resolve(file); } };
const under = (file, dir) => file === dir || file.startsWith(dir === '/' ? '/' : dir + '/');

/** The files of Git itself are written by git. */
function inRepository(target) {
  const parts = target.split('/');
  if (parts.includes('.git')) return true;
  // One without a working tree has the same files under another name.
  for (let dir = path.dirname(target); dir !== '/'; dir = path.dirname(dir))
    if (['HEAD', 'objects', 'refs'].every(name => fs.existsSync(path.join(dir, name)))) return true;
  return false;
}

/**
 * Where the agent's file tools may write: the project, its own notes, skills, and one folder for temporary files. This is a list
 * of places, and not of names to avoid, because the settings of other programs have too many names.
 */
export function mayWrite(target, { home, stateDir, work }) {
  const state = real(stateDir), own = real(home);
  if (inRepository(target)) return false;
  if (under(target, state)) {
    const [first, second] = path.relative(state, target).split('/');
    return /^workspace(?:-.+)?$/.test(first) && second !== undefined && !['.openclaw', 'hooks'].includes(second);
  }
  // Settings of OpenClaw for a project.
  if (target.split('/').includes('.openclaw')) return false;
  for (const dir of [real(process.env.TMPDIR || '/tmp'), real('/tmp')]) if (target !== path.join(dir, 'work') && under(target, path.join(dir, 'work'))) return true;
  for (const dir of ['.claude/skills', '.agents/skills']) if (target !== path.join(own, dir) && under(target, path.join(own, dir))) return true;
  // Not when the project is the home folder itself or one above it.
  return work.map(real).some(dir => dir !== '/' && !under(state, dir) && !under(own, dir) && under(target, dir) && target !== dir);
}

const AGENTHUB = 'AgentHub: ';
const ONLY_AUTO = 'Only a session with auto-approve may do that.';

/** The reason why a call is refused, or ''. */
export function refusal(event, place, session = {}) {
  const tool = String(event?.toolName ?? ''), params = event?.params ?? {};
  // The longest name first: "a" and "a__b" can both be servers.
  const server = [...place.servers].sort((a, b) => b.length - a.length).find(({ tools }) => tool.startsWith(tools + '__'));
  if (server) return ofServer(server, tool.slice(server.tools.length + 2), params, place, event, session);
  if (tool === 'exec') {
    const asked = ['elevated', 'security', 'ask', 'node'].filter(name => params[name]);
    if (params.host && !['auto', 'gateway'].includes(params.host)) asked.push('host');
    // The list of the session has commands, and not the variables they may get.
    if (params.env && Object.keys(params.env).length) return `${AGENTHUB}"env" cannot be used here. Leave it out, or use an option of the command itself.`;
    if (asked.length) return `${AGENTHUB}"${asked.join('", "')}" cannot be used here. Leave it out.`;
    if (place.rulesIntact()) return '';
    return place.forGood?.() ? `${AGENTHUB}the file with the rules for commands was changed again and again, so no command runs until this session is paused and resumed.`
      : `${AGENTHUB}the file with the rules for commands had been changed. It is set again, so try once more.`;
  }
  if (tool === 'sessions_spawn' && params.attachments?.length) return `${AGENTHUB}files cannot be handed to a sub-agent here. Write them to the workspace and name their path.`;
  if (tool === 'sessions_spawn') {
    // The folder it works in, as if it wrote a file there. OpenClaw drops the spaces around it, and an empty one.
    const folder = typeof params.cwd === 'string' ? params.cwd.trim() : params.cwd;
    if (relative(folder) && !inOurFolders(session, place)) return `${AGENTHUB}Use a full cwd starting with /, or leave it out.`;
    return folder === undefined || folder === '' ? '' : ofFiles([typeof folder === 'string' ? `${folder}/file` : undefined], place, event, session);
  }
  if (PASS.has(tool)) return '';
  if (!Object.hasOwn(WRITES, tool)) return `${AGENTHUB}the tool "${tool.replace(/[^\w.-]/g, '').slice(0, 60)}" is not available in this session. ${ONLY_AUTO}`;
  const files = WRITES[tool](params);
  return ofFiles(files.length ? files : [undefined], place, event, session);
}

function ofServer(server, tool, params, place, event, session) {
  const known = Object.hasOwn(FILE_ARGUMENTS, server.name) ? FILE_ARGUMENTS[server.name] : undefined;
  // What a server of the person may write is the person's choice.
  if (!known) return '';
  const files = [];
  for (const [name, value] of fileArguments(params)) {
    const kind = Object.hasOwn(known, tool) ? known[tool][name] : undefined;
    if (!kind) return `${AGENTHUB}the argument "${name.replace(/[^\w.-]/g, '').slice(0, 60)}" of this tool is not checked yet, so it cannot be used here.`;
    if (kind === 'write') files.push(value);
  }
  return ofFiles(files, place, event, session);
}

const relative = file => typeof file === 'string' && file !== '' && !/^@?[~/]/.test(file);

/** Whether a relative path starts in a folder that `place` knows. Only the conversation of the main agent says so. */
const inOurFolders = (session, place) => typeof session?.sessionKey === 'string' && session.sessionKey.toLowerCase().startsWith(`agent:${place.agent.toLowerCase()}:`) && !/:(?:subagent|acp):/i.test(session.sessionKey);

function ofFiles(files, place, event, session) {
  for (const file of files) {
    if (relative(file) && !inOurFolders(session, place)) return `${AGENTHUB}Use a full path starting with / in this conversation.`;
    // Relative to the folder OpenClaw works in, and to the agent's workspace: the two tools do not agree which one it is.
    // And both ways to read ".." after a link: the system goes up from where it leads, OpenClaw shortens a relative path before.
    for (const cwd of place.folders(event)) for (const shorten of [false, true]) {
      const target = realTarget(file, cwd, place.home, shorten);
      if (!target) return `${AGENTHUB}it is not clear which file this would change. Use a plain path.`;
      if (!mayWrite(target, place)) return `${AGENTHUB}the agent can write in the project, in its own notes, in skills, and for temporary files in /tmp/work and ~/tmp/work, but not here. ${ONLY_AUTO}`;
    }
  }
  return '';
}
