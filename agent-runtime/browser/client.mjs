const MAX_RESPONSE_BYTES = 64 * 1024;

// Why a secret was not typed, in fixed words as well. The site comes with it when the browser knows it.
export const SECRET_ERRORS = Object.freeze({
  browser_not_running: 'The browser is not running. Open the page first.',
  browser_secret_unknown: 'This session has no browser secret of that name. secrets_list shows what it has.',
  browser_site_not_allowed: 'The owner has not allowed this secret on this website. Do not try to type it another way. Say which website asks for it.',
  browser_site_not_https: 'Secrets are typed only on https websites.',
  browser_no_text_field: 'No text field has the focus. Take a new snapshot.',
  browser_not_a_password_field: 'The owner allows this secret in password fields only.',
  browser_field_not_editable: 'The field cannot be changed now. Take a new snapshot.',
  browser_field_unclear: 'It is not clear which field is in use. Nothing was typed. Take a new snapshot.',
  browser_secret_too_short: 'Typing a browser secret by name requires at least 8 characters.',
  browser_secret_too_long: 'The field is too short for this secret. Nothing was typed.',
  browser_secret_failed: 'The secret was not typed. Take a new snapshot.',
  browser_secret_unconfirmed: 'It could not be confirmed that the field holds the secret. Take a new screenshot, and do not type it again before you have looked.',
  browser_reopen_page: 'The browser restarted. Open tabs, unsaved input and sign-ins not kept in cookies were lost. Direct browser access (9222) is now off. Open the page again.',
  browser_prepare_failed: 'The browser could not confirm preparation. Nothing was typed. Stop the browser and open it again.',
  browser_restart_needed: 'This browser was started before an update. Call browser_stop, then browser_start, and sign in again.'
});

// Why the hub gave no browser, in fixed words. Only these codes reach the agent; whatever else an answer
// holds does not.
export const START_ERRORS = Object.freeze({
  browser_disabled: 'The browser is switched off for this session. Do the task without it or say that it needs one.',
  browser_run_not_current: 'This is not the current run of this routine, so it gets no browser.',
  browser_runtime_outdated: 'The runtime of this routine is too old for the browser. Say that its owner has to update it.',
  browser_run_blocked: 'This run was reported as blocked, so its browser stays closed. Finish with what you have done so far.',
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

  blocked(kind, clientId) { return this.#request('POST', { kind, clientId }, '/blocked'); }

  dialog(body = {}) { return this.#request('POST', body, '/dialog'); }
  typeSecret(name) { return this.#request('POST', { name }, '/secret-v3'); }

  page(body) {
    return this.#request('POST', body, body.action === 'downloadClick' ? '/downloads' : '/page');
  }
  downloads(id) {
    return this.#request('GET', undefined, id ? '/downloads?transferId=' + encodeURIComponent(id) : '/downloads');
  }

  requestUpload(metadata, signal) { return this.#request('POST', metadata, '/uploads', signal); }
  uploadStatus(id, signal) { return this.#request('GET', undefined, '/uploads/' + encodeURIComponent(id), signal); }
  cancelUpload(id) { return this.#request('DELETE', undefined, '/uploads/' + encodeURIComponent(id)); }
  deliverUpload(id, bytes, signal) {
    // A missing file and a readable zero-byte file must have different outcomes.
    return this.#request('POST', bytes ?? Buffer.alloc(0), '/uploads/' + encodeURIComponent(id) +
      (bytes === null ? '?changed=true' : ''), signal);
  }

  async #request(method, payload, path = '', signal) {
    const binary = Buffer.isBuffer(payload);
    const timeout = AbortSignal.timeout(binary ? 125000 : path.startsWith('/uploads/') ? 8000 :
      // The hub first asks the browser for its page and afterwards waits until it is closed.
      path === '/blocked' ? 90_000 : ['/page', '/secret-v3', '/downloads', '/uploads'].includes(path) ? 55000 : payload ? 8000 : 300_000);
    const response = await this.fetchImpl(this.url + path, {
      method,
      headers: { 'X-Agent-Token': this.token, Accept: 'application/json', ...this.run,
        ...(payload && { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' }) },
      body: binary ? payload : payload && JSON.stringify(payload),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    const bytes = await readBounded(response, path === '/page' ? 32 * 1024 * 1024 : MAX_RESPONSE_BYTES);
    if (!response.ok) throw refusal(bytes) ?? new Error(`browser_backend_http_${response.status}`);
    if (response.status === 204 || bytes.length === 0) return null;
    try { return JSON.parse(new TextDecoder().decode(bytes)); }
    catch { throw new Error('browser_backend_invalid_json'); }
  }
}

function refusal(bytes) {
  try {
    const { code, site } = JSON.parse(new TextDecoder().decode(bytes));
    if (Object.hasOwn(START_ERRORS, code)) return new Error(code);
    if (Object.hasOwn(SECRET_ERRORS, code)) return Object.assign(new Error(code), typeof site === 'string' && { site });
  } catch { /* Not one of the hub's answers. */ }
  return undefined;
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
