const MAX_RESPONSE_BYTES = 64 * 1024;

// Why the hub gave no browser, in fixed words. Only these codes reach the agent; whatever else an answer
// holds does not.
export const START_ERRORS = Object.freeze({
  browser_disabled: 'The browser is switched off for this session. Do the task without it or say that it needs one.',
  browser_run_not_current: 'This is not the current run of this routine, so it gets no browser.',
  browser_runtime_outdated: 'The runtime of this routine is too old for the browser. Say that its owner has to update it.',
  browser_limit_reached: 'Too many browsers are running. Try again later.',
  browser_previous_stopping: 'The previous browser is still stopping. Try again in a minute.',
  browser_status_unknown: 'The cluster did not answer. Try again.',
  unschedulable: 'No node has room for the browser. Try again later.',
  image_pull: 'The browser image could not be loaded.',
  startup_timeout: 'The browser did not start in time. Try again.',
  cdp_unavailable: 'The browser failed to start. Try again.',
  vnc_unavailable: 'The browser failed to start. Try again.',
  lease_conflict: 'Another browser of this session is in the way. Try again.'
});

export class BrowserBackendClient {
  constructor(env = process.env, fetchImpl = globalThis.fetch) {
    const callbackUrl = env.AGENTHUB_CALLBACK_URL;
    const token = env.AGENTHUB_CALLBACK_TOKEN;
    if (!callbackUrl || !token) throw new Error('browser_backend_not_configured');
    let parsed;
    try { parsed = new URL(callbackUrl); } catch { throw new Error('browser_backend_invalid_url'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('browser_backend_invalid_url');
    this.url = `${parsed.toString().replace(/\/$/, '')}/browser`;
    this.token = token;
    // Which run and pod of a routine asks. Its address alone can already belong to the next run.
    this.run = env.AGENTHUB_RUN_UID && env.AGENTHUB_POD_UID
      ? { 'X-Agent-Run': env.AGENTHUB_RUN_UID, 'X-Agent-Pod': env.AGENTHUB_POD_UID } : {};
    this.fetchImpl = fetchImpl;
  }

  start() { return this.#request('POST'); }
  status() { return this.#request('GET'); }
  async stop() { await this.#request('DELETE'); return { phase: 'Stopped' }; }

  dialog(body = {}) { return this.#request('POST', body); }

  page(body) { return this.#request('POST', body, '/page'); }

  async #request(method, payload, path = '/dialog') {
    const response = await this.fetchImpl(payload ? this.url + path : this.url, {
      method,
      headers: { 'X-Agent-Token': this.token, Accept: 'application/json', ...this.run,
        ...(payload && { 'Content-Type': 'application/json' }) },
      body: payload && JSON.stringify(payload),
      signal: AbortSignal.timeout(path === '/page' ? 55000 : payload ? 8000 : 300_000)
    });
    const bytes = await readBounded(response, path === '/page' ? 32 * 1024 * 1024 : MAX_RESPONSE_BYTES);
    if (!response.ok) throw new Error(startError(bytes) ?? `browser_backend_http_${response.status}`);
    if (response.status === 204 || bytes.length === 0) return null;
    try { return JSON.parse(new TextDecoder().decode(bytes)); }
    catch { throw new Error('browser_backend_invalid_json'); }
  }
}

function startError(bytes) {
  try {
    const { code } = JSON.parse(new TextDecoder().decode(bytes));
    return Object.hasOwn(START_ERRORS, code) ? code : undefined;
  } catch { return undefined; }
}

async function readBounded(response, limit) {
  if (Number(response.headers.get('content-length')) > limit)
    throw new Error('browser_backend_response_too_large');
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
      throw new Error('browser_backend_response_too_large');
    }
    chunks.push(value);
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}
