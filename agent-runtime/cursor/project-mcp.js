'use strict';

const fs = require('node:fs');
const path = require('node:path');

const RESERVED = ['agenthub_browser', 'agenthub_sessions', 'agenthub_files', 'agenthub_network', 'skill-library'];
const MAX_BYTES = 1024 * 1024;

/**
 * The project directory Cursor takes `.cursor/mcp.json` from: the root of the Git repository the agent
 * starts in, else the directory itself. Measured with CLI 2026.12.29: neither a parent outside the
 * repository nor a repository further down is read, and a `.git` file (a worktree) counts as well.
 */
function projectRoot(workdir) {
  const start = path.resolve(workdir);
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (dir === path.dirname(dir)) return start;
  }
}

/** JSON without comments and trailing commas, which Cursor accepts. One pass: a repository chooses this text. */
function plainJson(text) {
  const out = [];
  let comma = -1;
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
      out.push(text.slice(start, i + 1));
      comma = -1;
    } else if (char === '/' && text[i + 1] === '/') {
      // Cursor ends the comment at a lone carriage return as well.
      while (i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r') i++;
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else {
      if ((char === '}' || char === ']') && comma >= 0) out[comma] = '';
      if (char === ',') comma = out.length;
      else if (!/\s/.test(char)) comma = -1;
      out.push(char);
    }
  }
  return out.join('');
}

function readProjectFile(file) {
  // Not blocking, and checked after opening: the repository can hold a pipe or a link to a device here.
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('not a regular file of at most 1 MiB');
    const buffer = Buffer.alloc(stat.size);
    return buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, stat.size, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Built-in servers that the project's own MCP file replaces. For a name in both files Cursor takes the
 * project's entry and asks before it loads it, so ours is missing either way. The file is only read:
 * it belongs to the repository. Whatever is wrong with it, the session starts.
 */
function shadowedServers(workdir, warn = console.error) {
  try {
    const file = path.join(projectRoot(workdir), '.cursor', 'mcp.json');
    if (!fs.existsSync(file)) return [];
    const servers = JSON.parse(plainJson(readProjectFile(file)))?.mcpServers;
    // Cursor drops an entry without a command or a url, and ours stays.
    return RESERVED.filter(name => servers && Object.hasOwn(servers, name)
      && (typeof servers[name]?.command === 'string' || typeof servers[name]?.url === 'string'));
  } catch (error) {
    // Not the message of a parse error: it quotes the file.
    warn('[entrypoint] The project\'s .cursor/mcp.json was not checked for reserved names: '
      + (error instanceof SyntaxError ? 'it is not valid JSON' : error.code || error.message));
    return [];
  }
}

module.exports = { RESERVED, plainJson, projectRoot, shadowedServers };
