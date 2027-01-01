'use strict';

// A token from `claude setup-token` instead of a sign-in (docs/claude-setup-token.md). It stays in this process and goes
// to the CLI as a variable: in ~/.claude it would be a login file the watcher, the archive and the hub's refresh know.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const VARIABLE = 'CLAUDE_CODE_OAUTH_TOKEN';
const MOUNT = '/secrets/claude/credentials.json';
const MAX_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;
// A CLI with the extension reports within a few seconds; a slow node must not make that a false notice.
const EXTENSION_GRACE_MS = 60_000;

function parse(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_BYTES) return null;
  try {
    const value = JSON.parse(buffer.toString('utf8'));
    if (!value || typeof value !== 'object' || Object.keys(value).length !== 1) return null;
    const token = value.claudeSetupToken?.token;
    return typeof token === 'string' && /^sk-ant-oat\d\d-[A-Za-z0-9_-]{20,400}$/.test(token) ? token : null;
  } catch { return null; }
}

const fingerprint = token => crypto.createHash('sha256').update(token).digest('hex');
const loginFile = env => path.join(env.HOME || '/home/agent', '.claude', '.credentials.json');
// For the watcher, which is a process of its own: while it is there, a login without an identity is not uploaded.
const markFile = env => path.join(env.HOME || '/home/agent', '.agenthub', 'claude-setup-token');

let current = null;
// Also a replaced token is taken out of what people read: it stays in the scrollback and works until it is revoked.
const seen = new Set();

function use(token, env, fsImpl = fs) {
  current = token;
  if (token) {
    seen.add(token);
    fsImpl.mkdirSync(path.dirname(markFile(env)), { recursive: true, mode: 0o700 });
    fsImpl.writeFileSync(markFile(env), '', { mode: 0o600 });
    fsImpl.rmSync(loginFile(env), { force: true });
  } else fsImpl.rmSync(markFile(env), { force: true });
}

/** What the pod was given. Called once, before the first start. */
function load(env, fsImpl = fs, mount = env.AGENTHUB_CLAUDE_MOUNT || MOUNT) {
  seen.clear();
  let token = null;
  if (env.AGENTHUB_AUTH_MODE !== 'customendpoint') {
    try { token = parse(fsImpl.readFileSync(mount)); } catch {}
  }
  if (token) use(token, env, fsImpl); else current = null;
}

/** The token the CLI runs on. None after the person signed in here: the CLI would ignore that login beside a token. */
function active(env, fsImpl = fs) {
  return current && !fsImpl.existsSync(loginFile(env)) ? current : null;
}

/** The environment of one CLI start. */
function startEnv(env, fsImpl = fs) {
  if (!current) return env;
  const own = { ...env };
  // An API key goes before a token in the CLI, and would be billed.
  delete own.ANTHROPIC_API_KEY;
  delete own.ANTHROPIC_AUTH_TOKEN;
  const token = active(env, fsImpl);
  if (token) own[VARIABLE] = token;
  return own;
}

/**
 * Tells the hub when Claude refuses the token, and the person when Claude Code runs without our extension. The refusal is
 * read from the conversation file, where the CLI writes its own kind for it: the words on the screen can be the agent's.
 */
function createWatch({ env, files, send, extensionAlive, interactive, now = Date.now, fsImpl = fs }) {
  let since = Infinity, token = null, previous, refused = false, reading = null, shown = '[]', sending = Promise.resolve();

  const extensionMissing = () => !!token && interactive && now() - since > EXTENSION_GRACE_MS && !extensionAlive();

  function report() {
    const notices = [...(refused ? ['setup-token-refused'] : []), ...(extensionMissing() ? ['extension-missing'] : [])];
    if (JSON.stringify(notices) === shown) return;
    shown = JSON.stringify(notices);
    // In order: a retry of the last report must not land after this one.
    sending = sending.then(() => send('/runtime-notices', { notices })).catch(() => {});
  }

  function started() {
    since = now();
    token = active(env, fsImpl);
    previous = undefined;
    refused = false;
    void report();
  }

  async function read(file) {
    if (!token || refused || !file) return;
    let handle;
    try {
      handle = await files.open(file, 'r');
      const { size, mtimeMs } = await handle.stat();
      const mark = file + ':' + size + ':' + mtimeMs;
      if (mark === previous || mtimeMs < since) return;
      const offset = Math.max(0, size - TAIL_BYTES);
      const bytes = Buffer.alloc(size - offset);
      await handle.read(bytes, 0, bytes.length, offset);
      previous = mark;
      const told = token;
      for (const line of bytes.toString().split('\n')) {
        if (!line.includes('"authentication_failed"')) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row.isApiErrorMessage !== true || row.error !== 'authentication_failed' || !(Date.parse(row.timestamp) >= since)) continue;
        refused = true;
        await send('/setup-token-refused', { fingerprint: fingerprint(told) });
        return;
      }
    } catch {
      // The CLI can replace the file during a read; the next look sees it.
    } finally { await handle?.close().catch(() => {}); }
  }

  function check(file) {
    reading ??= read(file).then(report).catch(() => {}).finally(() => { reading = null; });
    return reading;
  }

  return { started, check, extensionMissing };
}

module.exports = { VARIABLE, parse, fingerprint, load, use, active, startEnv, createWatch, markFile,
  secretValues: () => [...seen].map(value => [VARIABLE, value]), inUse: () => current !== null };

// For the entrypoint: does this file hold a setup token?
if (require.main === module) {
  let token = null;
  try { token = parse(fs.readFileSync(process.argv[2])); } catch {}
  process.exit(token ? 0 : 1);
}
