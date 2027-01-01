const MAX_RESPONSE_BYTES = 64 * 1024;
// Session collections grow with the owner's history; the single-object limit rejects even
// modest installations before list() can apply its filters. Keep a separate bounded budget.
const MAX_SESSION_LIST_BYTES = 4 * 1024 * 1024;
// A transcript page is sized by the caller (maxChars, up to 1M characters); UTF-8 needs headroom
// above that before the guard would reject a page that was asked for.
const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
// A conversation archive: the hub accepts state up to 200 MB (SessionStateTransfer.MaxArchiveBytes).
const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;

export class AgentHubClient {
  constructor(env = process.env, fetchImpl = globalThis.fetch) {
    const baseUrl = env.AGENTHUB_URL;
    const token = env.AGENTHUB_TOKEN;
    if (!baseUrl) throw new Error('agenthub_not_configured');
    let parsed;
    try { parsed = new URL(baseUrl); } catch { throw new Error('agenthub_invalid_url'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('agenthub_invalid_url');
    this.baseUrl = parsed.toString().replace(/\/$/, '');
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  readShareLink(link, { offset, max } = {}) {
    return this.#request('POST', '/api/remote/share-link/read', { link, offset, max }, MAX_TRANSCRIPT_BYTES);
  }

  sendShareLink(link, message) {
    return this.#request('POST', '/api/remote/share-link/send', { link, message });
  }

  update(id, body = {}) {
    return this.#request('PATCH', `/api/remote/sessions/${encodeURIComponent(id)}`, body);
  }

  create(body = {}) {
    const payload = {
      ...body,
      mode: body.mode ?? 'Interactive'
    };
    return this.#request('POST', '/api/remote/sessions', payload);
  }

  get(id) {
    return this.#request('GET', `/api/remote/sessions/${encodeURIComponent(id)}`);
  }

  /**
   * One page of a session's transcript. `offset` is the previous page's `nextOffset`, so a poller
   * transfers only what is new instead of the whole transcript on every call.
   *
   * Allowed a larger response than the other calls: a transcript page is the one reply whose size
   * the caller chooses, and the 64 KB ceiling meant for small JSON objects would reject a page the
   * caller explicitly asked for.
   */
  transcript(id, { offset, maxChars } = {}) {
    const query = new URLSearchParams();
    if (offset !== undefined) query.set('offset', String(offset));
    if (maxChars !== undefined) query.set('maxChars', String(maxChars));
    const suffix = query.size === 0 ? '' : `?${query}`;
    return this.#request(
      'GET', `/api/remote/sessions/${encodeURIComponent(id)}/transcript${suffix}`,
      undefined, MAX_TRANSCRIPT_BYTES);
  }

  conversation(id, { offset, max } = {}) {
    const query = new URLSearchParams();
    if (offset !== undefined) query.set('offset', String(offset));
    if (max !== undefined) query.set('max', String(max));
    return this.#request('GET', `/api/remote/sessions/${encodeURIComponent(id)}/conversation?${query}`,
      undefined, MAX_TRANSCRIPT_BYTES);
  }

  messages(id, { cursor, limit } = {}) {
    const query = new URLSearchParams();
    if (cursor !== undefined) query.set('cursor', cursor);
    if (limit !== undefined) query.set('limit', String(limit));
    return this.#request('GET', `/api/remote/sessions/${encodeURIComponent(id)}/messages?${query}`,
      undefined, MAX_TRANSCRIPT_BYTES);
  }

  projects() {
    return this.#request('GET', '/api/remote/projects', undefined, MAX_SESSION_LIST_BYTES);
  }

  project(id) {
    return this.#request('GET', `/api/remote/projects/${encodeURIComponent(id)}`);
  }

  mcpServers() {
    return this.#request('GET', '/api/remote/mcp-servers', undefined, MAX_SESSION_LIST_BYTES);
  }

  async list(filters = {}) {
    const sessions = await this.#request('GET', '/api/remote/sessions', undefined, MAX_SESSION_LIST_BYTES);
    const list = Array.isArray(sessions) ? sessions : [];
    return list.filter(session => {
      if (filters.parentSessionId !== undefined && session.parentSessionId !== filters.parentSessionId) {
        return false;
      }
      if (filters.phase !== undefined && session.phase !== filters.phase) {
        return false;
      }
      return true;
    });
  }

  control(id, operation, request) {
    return this.#request('POST', `/api/remote/sessions/${encodeURIComponent(id)}/control/${operation}`, request);
  }

  async delete(id) {
    await this.#request('DELETE', `/api/remote/sessions/${encodeURIComponent(id)}`);
    return { deleted: true };
  }

  clearContext(id, followUp) {
    return this.#request('POST', `/api/remote/sessions/${encodeURIComponent(id)}/context-clear`, { followUp });
  }

  /** Continues a finished autonomous session interactively (docs/session-mode-conversion.md). */
  convert(id, body = {}) {
    return this.#request('POST', `/api/remote/sessions/${encodeURIComponent(id)}/convert`,
      { mode: 'interactive', ...body });
  }

  /** Owner sessions as an agent directory, optionally scoped to one project. */
  async listAgents(projectId) {
    const sessions = await this.list();
    return projectId === undefined ? sessions : sessions.filter(session => session.projectId === projectId);
  }

  /** Provider accounts, git PATs and API-key presence the token may use — never a secret. */
  credentials() {
    return this.#request('GET', '/api/remote/credentials');
  }

  /** The account a session runs on, its limit state and the alternatives (docs/account-limits.md). */
  accountStatus(sessionId) {
    return this.#request('GET', `/api/remote/sessions/${encodeURIComponent(sessionId)}/account`);
  }

  /** Moves a running session to another stored account; the pod restarts its agent with resume. */
  switchAccount(sessionId, credentialId) {
    return this.#request('PATCH', `/api/remote/sessions/${encodeURIComponent(sessionId)}/credential`, { credentialId });
  }

  /** Sends a message/task to an owned session (stored as an external message). The flags are
   * only sent when set, so a plain send looks exactly as it did before they existed. */
  sendAgentMessage(sessionId, message, { priority, interrupt } = {}) {
    const payload = { body: message };
    if (priority !== undefined) payload.priority = priority;
    if (interrupt !== undefined) payload.interrupt = interrupt;
    return this.#request('POST', `/api/remote/sessions/${encodeURIComponent(sessionId)}/messages`, payload);
  }

  // ---------------------------------------------------------------- sharing (enterprise)

  /** Direct grants and links of an owned session; never the link tokens. */
  listShares(sessionId) {
    return this.#request('GET', `${sharesPath(sessionId)}`);
  }

  shareWithUser(sessionId, recipient, role = 'Viewer') {
    return this.#request('POST', `${sharesPath(sessionId)}/users`, { recipient, role });
  }

  async unshareUser(sessionId, recipient) {
    await this.#request('DELETE', `${sharesPath(sessionId)}/users/${encodeURIComponent(recipient)}`);
    return { recipient, removed: true };
  }

  /** Mints a link; the response's `url` is the only copy of the secret. */
  createShareLink(sessionId, { role = 'Viewer', expiresAt } = {}) {
    return this.#request('POST', `${sharesPath(sessionId)}/links`, { role, expiresAt: expiresAt ?? null });
  }

  async deleteShareLink(sessionId, linkId) {
    await this.#request('DELETE', `${sharesPath(sessionId)}/links/${encodeURIComponent(linkId)}`);
    return { linkId, removed: true };
  }

  /** Sessions other owners shared with the token owner, in the sanitised shared-session shape. */
  listSharedWithMe() {
    return this.#request('GET', '/api/remote/sessions/shared', undefined, MAX_SESSION_LIST_BYTES);
  }

  // ------------------------------------------------------------- continue locally (#453)

  transferStatus(id) {
    return this.#request('GET', `/api/remote/sessions/${encodeURIComponent(id)}/transfer`);
  }

  /** Pauses a live session when confirmed and waits for its final state; see docs/session-transfer.md. */
  takeLocal(id, { directory, confirm }) {
    return this.#request('POST', `/api/remote/sessions/${encodeURIComponent(id)}/transfer/take-local`,
      { directory, confirm: Boolean(confirm), link: false });
  }

  /** The conversation retargeted at `directory`, as a tar.gz relative to the home directory. */
  async localArchive(id, directory) {
    const query = new URLSearchParams({ directory });
    const response = await this.fetchImpl(
      `${this.baseUrl}/api/remote/sessions/${encodeURIComponent(id)}/transfer/local-archive?${query}`, {
        headers: { Authorization: `Bearer ${this.token}` },
        redirect: 'error', signal: AbortSignal.timeout(300_000)
      });
    const bytes = await readBounded(response, MAX_ARCHIVE_BYTES);
    if (!response.ok) throw httpError(response.status, bytes);
    return { archive: bytes, resumeId: response.headers.get('x-agenthub-resume-id') };
  }

  async handBack(id, archive, { resume }) {
    const response = await this.fetchImpl(
      `${this.baseUrl}/api/remote/sessions/${encodeURIComponent(id)}/transfer/hand-back?resume=${resume ? 'true' : 'false'}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/gzip', Accept: 'application/json' },
        body: archive, redirect: 'error', signal: AbortSignal.timeout(300_000)
      });
    const bytes = await readBounded(response, MAX_RESPONSE_BYTES);
    if (!response.ok) throw httpError(response.status, bytes);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  listFiles(sessionId) {
    return this.#request('GET', `/api/remote/sessions/${encodeURIComponent(sessionId)}/files`, undefined, 1_000_000);
  }

  async fileContent(sessionId, fileId, maxBytes = 52 * 1024 * 1024) {
    const response = await this.fetchImpl(`${this.baseUrl}/api/remote/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}/content`, {
      headers: { Authorization: `Bearer ${this.token}` },
      redirect: 'error', signal: AbortSignal.timeout(300_000)
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`agenthub_http_${response.status}`);
    }
    return readBounded(response, maxBytes);
  }

  async #request(method, path, body, maxBytes = MAX_RESPONSE_BYTES) {
    const headers = {
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      Accept: 'application/json'
    };
    const init = { method, headers, signal: AbortSignal.timeout(300_000) };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, init);
    const bytes = await readBounded(response, maxBytes);
    if (!response.ok) throw httpError(response.status, bytes);
    if (response.status === 204 || bytes.length === 0) return null;
    try { return JSON.parse(new TextDecoder().decode(bytes)); }
    catch { throw new Error('agenthub_invalid_json'); }
  }
}

function httpError(status, bytes) {
  const error = new Error(`agenthub_http_${status}`);
  // The one thing read from an error body: a code the backend chose (e.g. unknown_recipient).
  // The message text is left behind on purpose — it is for people, and the tool answers with
  // a fixed vocabulary.
  const code = errorCode(bytes);
  if (code !== undefined) error.code = code;
  return error;
}

function sharesPath(sessionId) {
  return `/api/remote/sessions/${encodeURIComponent(sessionId)}/shares`;
}

function errorCode(bytes) {
  if (bytes.length === 0) return undefined;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return typeof parsed?.code === 'string' ? parsed.code : undefined;
  } catch {
    return undefined;
  }
}

async function readBounded(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('agenthub_response_too_large');
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error('agenthub_response_too_large');
    }
    chunks.push(value);
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}
