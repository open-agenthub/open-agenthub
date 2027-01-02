'use strict';

const { scheduleCredentialChecks, flushOnExit, SHUTDOWN_FLUSH_MS } = require('../common/credential-watch');
const fs = require('node:fs');
const path = require('node:path');

const { KnownHashes, baselineFile, sha256 } = require('../common/credential-install');
const { readIdentity, encodeIdentityHeader } = require('./account-identity');
const { markFile } = require('./setup-token');

const MAX_CREDENTIAL_BYTES = 64 * 1024;

function validCredential(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_CREDENTIAL_BYTES) return false;
  try {
    const value = JSON.parse(buffer.toString('utf8'));
    if (value === null || Array.isArray(value) || typeof value !== 'object') return false;
    const oauth = value.claudeAiOauth;
    if (oauth === null || Array.isArray(oauth) || typeof oauth !== 'object') return false;
    // When the provider answers a refresh with invalid_grant, the CLI blanks its own file
    // (empty tokens, expiresAt 0). Uploading that would overwrite the stored account, and every
    // session started afterwards would come up logged out (issue #116).
    return typeof oauth.accessToken === 'string' && oauth.accessToken !== '' && oauth.refreshToken !== '';
  } catch {
    return false;
  }
}

function watchCredential(options) {
  const {
    source, callbackUrl, callbackToken,
    fetchImpl = globalThis.fetch, logger = console,
    fsImpl = fs,
    expectCreate = false, baselineHash, baselineFile: baselinePath,
    identitySource, identityRequired = () => false
  } = options || {};
  if (!source || !callbackUrl || !callbackToken || typeof fetchImpl !== 'function') {
    throw new Error('Credential watcher requires source, callback URL, callback token, and fetch');
  }

  const hasBaseline = typeof baselineHash === 'string' && /^[a-f0-9]{64}$/.test(baselineHash);
  let initialized = hasBaseline;
  // Everything in here has either been uploaded or was installed by the hub itself (the
  // entrypoint's restore, or a swap by the session agent) and must not be echoed back.
  const known = new KnownHashes(hasBaseline ? baselineHash : undefined);

  async function readBounded() {
    let handle;
    try {
      handle = await fsImpl.promises.open(source, 'r');
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_CREDENTIAL_BYTES) return null;
      const body = await handle.readFile();
      return body.length <= MAX_CREDENTIAL_BYTES ? body : null;
    } finally {
      if (handle) await handle.close();
    }
  }

  function identityHeaders() {
    if (!identitySource) return {};
    const header = encodeIdentityHeader(readIdentity(identitySource, fsImpl));
    return header ? { 'X-Agent-Identity': header } : {};
  }

  async function runPoll() {
    // A swap by the session agent counts as "already uploaded", and marks the watcher as past
    // its first read even if the file did not exist when it started.
    if (baselinePath && known.adopt(baselinePath, fsImpl)) initialized = true;
    let body;
    try {
      body = await readBounded();
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        initialized = true;
        return;
      }
      logger.warn('[claude-auth] Credential file could not be checked.');
      return;
    }
    if (!body || !validCredential(body)) {
      initialized = true;
      return;
    }

    const hash = sha256(body);
    if (!initialized) {
      initialized = true;
      if (!expectCreate) {
        known.add(hash);
        return;
      }
    }
    if (known.has(hash)) return;
    const identity = identityHeaders();
    // Somebody signed in during a session on a setup token. Without a name a hub from before such tokens takes the
    // login for the session's account and overwrites the token, so this waits until the CLI has written who it is.
    if (!Object.keys(identity).length && identityRequired()) return;

    try {
      const response = await fetchImpl(callbackUrl.replace(/\/$/, '') + '/claude-credentials', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Token': callbackToken, ...identity },
        body
      });
      if (!response || !response.ok) throw new Error('Credential upload rejected');
      known.add(hash);
      logger.info('[claude-auth] Credential backup updated.');
    } catch {
      logger.warn('[claude-auth] Credential backup failed; it will be retried.');
    }
  }

  return scheduleCredentialChecks(runPoll, options);
}

if (require.main === module) {
  const home = process.env.HOME || '';
  const watcher = watchCredential({
    source: path.join(home, '.claude', '.credentials.json'),
    identitySource: path.join(home, '.claude.json'),
    baselineFile: baselineFile(process.env),
    callbackUrl: process.env.AGENTHUB_CALLBACK_URL,
    callbackToken: process.env.AGENTHUB_CALLBACK_TOKEN,
    expectCreate: process.env.AGENTHUB_CLAUDE_AUTH_EXPECT_CREATE === '1',
    baselineHash: process.env.AGENTHUB_CLAUDE_AUTH_BASELINE_SHA256,
    identityRequired: () => fs.existsSync(markFile(process.env)),
    unrefTimer: false
  });
  flushOnExit(watcher);
}

module.exports = { watchCredential, validCredential, MAX_CREDENTIAL_BYTES, SHUTDOWN_FLUSH_MS };
