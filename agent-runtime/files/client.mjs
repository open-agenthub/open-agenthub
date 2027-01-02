const MAX_RESPONSE_BYTES = 1_000_000;
// Error bodies are `{ code, message }` and a few dozen bytes; anything longer is not one of ours.
const MAX_ERROR_BYTES = 4096;
// Only the shape of a backend code is trusted, not its content: a short snake_case word cannot
// carry the callback token, a url or a stack trace into the model's context.
const CODE_SHAPE = /^[a-z][a-z0-9_]{0,63}$/;

export class FilesBackendClient {
  constructor(env = process.env, fetchImpl = globalThis.fetch) {
    const callbackUrl = env.AGENTHUB_CALLBACK_URL;
    const token = env.AGENTHUB_CALLBACK_TOKEN;
    if (!callbackUrl || !token) throw new Error('files_backend_not_configured');
    let parsed;
    try { parsed = new URL(callbackUrl); } catch { throw new Error('files_backend_invalid_url'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('files_backend_invalid_url');
    this.baseUrl = parsed.toString().replace(/\/$/, '');
    this.origin = parsed.origin;
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  capabilities() { return this.#json('GET', '/files/capabilities'); }
  list() { return this.#json('GET', '/files'); }
  deleteFiles(fileIds) { return this.#json('POST', '/files/delete', { fileIds }); }
  materialize(fileIds) { return this.#json('POST', '/files/materialize', { fileIds }); }
  reserve(body) { return this.#json('POST', '/files/reserve', { ...body, source: 'agent' }, 'reserve'); }
  complete(fileId) { return this.#json('POST', `/files/${encodeURIComponent(fileId)}/complete`, undefined, 'complete'); }
  present(fileId) { return this.#json('PUT', '/files/presentation', { fileId }, 'present'); }
  dismiss() { return this.#json('PUT', '/files/presentation', { fileId: null }, 'dismiss'); }
  // Files of sibling sessions in the same project. The backend decides which sessions those are
  // from this session's own token; the optional id only narrows the listing to one of them.
  projectFiles(sessionId) {
    return this.#json('GET', sessionId
      ? `/files/project?sessionId=${encodeURIComponent(sessionId)}`
      : '/files/project');
  }

  /**
   * Opens a file's content as a stream, through the API.
   *
   * Deliberately not the presigned url that materialize returns: that url expires after
   * PresignMinutes, so a read that happened any later than the listing failed with a signature
   * error the agent could only report as a missing file. This route has no deadline and keeps the
   * storage credential out of the agent's hands.
   *
   * Returns a stream rather than a buffer so the caller can write straight to disk — a document
   * belongs in the pod's filesystem where the agent can grep it, not in memory on its way into a
   * reply.
   */
  contentStream(fileId) {
    return this.#stream(`/files/${encodeURIComponent(fileId)}/content`);
  }

  /** The same, for a file that belongs to a sibling session in this session's project. */
  projectContentStream(sessionId, fileId) {
    return this.#stream(
      `/files/project/${encodeURIComponent(sessionId)}/${encodeURIComponent(fileId)}/content`);
  }

  async #stream(path) {
    const url = `${this.baseUrl}${path}`;
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: { 'X-Agent-Token': this.token },
      signal: AbortSignal.timeout(300_000)
    });
    if (!response.ok) throw await backendError(response, 'content');
    if (!response.body) throw new Error('file_not_found');
    return response.body;
  }

  async upload(descriptor, body, mimeType) {
    if (!descriptor || !['proxy', 'presigned'].includes(descriptor.kind) || !descriptor.url)
      throw new Error('files_upload_descriptor_invalid');
    const url = new URL(descriptor.url, `${this.origin}/`).toString();
    const headers = { ...(descriptor.headers ?? {}) };
    if (!Object.keys(headers).some(key => key.toLowerCase() === 'content-type'))
      headers['Content-Type'] = mimeType;
    if (descriptor.kind === 'proxy') headers['X-Agent-Token'] = this.token;
    const init = { method: 'PUT', headers, body, signal: AbortSignal.timeout(300_000) };
    if (body && typeof body.pipe === 'function') init.duplex = 'half';
    const response = await this.fetchImpl(url, init);
    if (!response.ok) throw await backendError(response, 'upload');
  }

  async #json(method, path, body, step) {
    const headers = { 'X-Agent-Token': this.token, Accept: 'application/json' };
    const init = { method, headers, signal: AbortSignal.timeout(300_000) };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, init);
    if (!response.ok) throw await backendError(response, step);
    const bytes = await readBounded(response, MAX_RESPONSE_BYTES);
    if (response.status === 204 || bytes.length === 0) return null;
    try { return JSON.parse(new TextDecoder().decode(bytes)); }
    catch { throw new Error('files_backend_invalid_json'); }
  }
}

/**
 * The failure as the agent can act on it: the status it always carried, plus the backend's own
 * code and the step that failed. A bare files_backend_http_400 was all present_file reported when
 * the backend refused a display name in the reserve step (#695); the agent could not tell that
 * from a bad upload or a missing file, and only guessed its way to a workaround.
 */
async function backendError(response, step) {
  const error = new Error(`files_backend_http_${response.status}`);
  error.status = response.status;
  if (step) error.step = step;
  try {
    const bytes = await readBounded(response, MAX_ERROR_BYTES);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed?.code === 'string' && CODE_SHAPE.test(parsed.code)) error.code = parsed.code;
  } catch {
    // No body, not JSON, or too long: the status is still the truth, just less of it.
  }
  return error;
}

async function readBounded(response, limit) {
  if (Number(response.headers.get('content-length')) > limit)
    throw new Error('files_backend_response_too_large');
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
      throw new Error('files_backend_response_too_large');
    }
    chunks.push(value);
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}
