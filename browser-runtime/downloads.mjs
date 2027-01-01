import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { join } from 'node:path';

const LIMIT = 50 * 1024 * 1024;
const header = (headers, name) => headers?.find(h => h.name.toLowerCase() === name)?.value || '';

function filename(value, fallback) {
  let name = value || fallback;
  try { name = decodeURIComponent(name); } catch { /* use the literal name */ }
  return Array.from(name.split(/[\\/]/).pop().normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '_').replace(/^\.+|[. ]+$/g, '').trim()).slice(-120).join('') || 'download';
}

function documentFile({ request, responseHeaders, responseStatusCode }) {
  if (responseStatusCode !== 200 || !/^https?:/.test(request.url)) return null;
  const url = new URL(request.url);
  const disposition = header(responseHeaders, 'content-disposition');
  const mime = header(responseHeaders, 'content-type').split(';')[0].trim().toLowerCase();
  if (!/^attachment\b/i.test(disposition) &&
      !['application/pdf', 'application/octet-stream', 'application/zip', 'text/csv'].includes(mime)) return null;
  const encoded = /;\s*filename\*=utf-8''([^;]+)/i.exec(disposition);
  const plain = /;\s*filename=(?:"([^"]+)"|([^;]+))/i.exec(disposition);
  let name = filename(encoded?.[1] || plain?.[1] || plain?.[2], url.pathname);
  if (mime === 'application/pdf' && !name.toLowerCase().endsWith('.pdf')) name += '.pdf';
  return { name, site: url.origin, size: Number(header(responseHeaders, 'content-length')) };
}

// One short-lived browser connection per click. Auto-attach pauses a new tab before
// its first request, including the case where the PDF viewer would replace the page.
export class Download {
  pending = new Map();
  next = 0;
  targets = new Map();
  discarded = 0;
  ready = Promise.withResolvers();

  constructor({ directory = '/downloads', limit = LIMIT, startMs = 60000, transferMs = 120000 } = {}) {
    Object.assign(this, { directory, limit, startMs, transferMs });
  }

  async arm(endpoint, page, save, fail) {
    this.save = save;
    this.fail = fail;
    const cdp = await page.context().newCDPSession(page);
    try {
      this.source = (await cdp.send('Target.getTargetInfo')).targetInfo.targetId;
      this.site = new URL(page.url()).origin;
      if (!/^https?:/.test(this.site)) throw new Error('invalid_browser_url');
    } finally { await cdp.detach(); }
    this.folder = await mkdtemp(join(this.directory, 'click-'));
    const version = await (await fetch(endpoint + '/json/version', { signal: AbortSignal.timeout(3000) })).json();
    const ws = this.ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error('interrupted'));
    });
    ws.onmessage = ({ data }) => this.event(JSON.parse(data)).catch(() => this.abort('interrupted'));
    ws.onclose = () => {
      for (const p of this.pending.values()) p.reject(new Error('interrupted'));
      this.pending.clear();
      this.abort('interrupted');
    };
    this.deadline(5000, 'interrupted');
    await this.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: this.folder, eventsEnabled: true });
    await this.send('Target.setAutoAttach', { autoAttach: true, flatten: true,
      waitForDebuggerOnStart: true, filter: [{ type: 'page' }] });
    await this.ready.promise;
    if (this.closed) throw new Error('interrupted');
    this.deadline(this.startMs, 'download_not_started');
  }

  deadline(ms, reason) {
    if (this.closed || this.finished) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.abort(reason), ms);
  }

  send(method, params, sessionId) {
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('interrupted'));
    const id = ++this.next;
    const pending = Promise.withResolvers();
    this.pending.set(id, pending);
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return pending.promise;
  }

  async event({ id, result, error, method, params, sessionId }) {
    if (id) {
      const p = this.pending.get(id);
      this.pending.delete(id);
      if (error) p.reject(new Error('browser_download_failed'));
      else p.resolve(result);
    } else if (this.closed || this.finished) return;
    else if (method === 'Runtime.bindingCalled' && params.name === this.binding &&
        this.targets.get(sessionId) === this.source && params.executionContextId === this.world) {
      this.clicked = true;
    } else if (method === 'Target.attachedToTarget') {
      const { targetInfo, sessionId: child, waitingForDebugger } = params;
      const source = targetInfo.targetId === this.source;
      try {
        if (source || (this.clicked && waitingForDebugger && targetInfo.openerId === this.source)) {
          this.targets.set(child, targetInfo.targetId);
          await this.send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Response' }] }, child);
          if (source) {
            // Merely arming the viewer must not let a background navigation start a transfer.
            const { executionContextId } = await this.send('Page.createIsolatedWorld',
              { frameId: this.source, worldName: 'agenthub-download' }, child);
            this.world = executionContextId;
            this.binding = 'click_' + randomUUID().replaceAll('-', '');
            await this.send('Runtime.addBinding', { name: this.binding, executionContextId }, child);
            const { exceptionDetails } = await this.send('Runtime.evaluate', {
              contextId: executionContextId,
              expression: `addEventListener('click', event => { if (event.isTrusted) ${this.binding}(''); }, { capture: true, once: true })`
            }, child);
            if (exceptionDetails) throw new Error('interrupted');
            this.ready.resolve();
          }
        }
      } finally {
        if (waitingForDebugger) await this.send('Runtime.runIfWaitingForDebugger', {}, child);
      }
    } else if (method === 'Fetch.requestPaused') {
      const { requestId, frameId } = params;
      const file = this.clicked && frameId === this.targets.get(sessionId) && documentFile(params);
      if (!file) return this.send('Fetch.continueRequest', { requestId }, sessionId);
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        await this.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, sessionId);
        // A popup whose first document never commits can block later clients
        // waiting for its initial DOM. Leave any tab that has navigated alone.
        if (frameId !== this.source) {
          const info = await this.send('Target.getTargetInfo', { targetId: frameId }).catch(() => null);
          if (info && !info.targetInfo.url)
            await this.send('Target.closeTarget', { targetId: frameId }).catch(() => {});
        }
      };
      try {
        if (!this.claim(file.size)) return;
        // The original response preserves the signed-in request and POST body.
        const { stream } = await this.send('Fetch.takeResponseBodyAsStream', { requestId }, sessionId);
        const handle = await open(join(this.folder, randomUUID()), 'wx+', 0o600);
        try {
          let size = 0;
          for (;;) {
            const { data, base64Encoded, eof } = await this.send('IO.read', { handle: stream, size: 65536 }, sessionId);
            if (data) {
              const chunk = Buffer.from(data, base64Encoded ? 'base64' : 'utf8');
              if (!size) this.deadline(this.transferMs, 'download_timeout');
              size += chunk.length;
              if (size > this.limit) return this.abort('too_large');
              await handle.writeFile(chunk);
            }
            if (eof) break;
          }
          await release();
          await this.finish(file, handle, size);
        } finally { await handle.close(); }
      } finally { await release(); }
    } else if (method === 'Browser.downloadWillBegin') {
      const { frameId, guid, suggestedFilename, url } = params;
      if (!this.clicked || ![...this.targets.values()].includes(frameId) || !/^[a-f0-9-]{36}$/i.test(guid) || !this.claim(0)) {
        return this.send('Browser.cancelDownload', { guid });
      }
      this.guid = guid;
      if (/^(blob|data):/.test(url)) return this.abort('page_generated_file');
      this.file = { name: filename(suggestedFilename, 'download'), site: /^https?:/.test(url) ? new URL(url).origin : this.site };
    } else if (method === 'Browser.downloadProgress' && params.guid === this.guid && this.guid) {
      if (params.totalBytes > this.limit || params.receivedBytes > this.limit) return this.abort('too_large');
      if (params.receivedBytes && !this.started) {
        this.started = true;
        this.deadline(this.transferMs, 'download_timeout');
      }
      if (params.state === 'canceled') return this.abort('interrupted');
      if (params.state !== 'completed') return;
      // A compatibility client may have changed the download folder. Only the
      // browser-generated ID inside this click's private folder is eligible.
      const path = join(this.folder, this.guid);
      if (params.filePath && params.filePath !== path) return this.abort('destination_changed');
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== params.receivedBytes) return this.abort('interrupted');
        await this.finish(this.file, handle, stat.size);
      } finally { await handle.close(); }
    }
  }

  claim(size) {
    if (this.claimed) { this.discarded++; return false; }
    this.claimed = true;
    if (size > this.limit) { this.abort('too_large'); return false; }
    return true;
  }

  async finish(file, handle, size) {
    if (!size) return this.abort('empty_file');
    if (size > this.limit) return this.abort('too_large');
    // Chromium can deliver multiple download events from a single handler.
    await new Promise(resolve => setTimeout(resolve, 300));
    if (this.closed) return;
    await this.save({ ...file, size, discarded: this.discarded }, handle.createReadStream({ start: 0, autoClose: false }));
    this.finished = true;
    clearTimeout(this.timer);
  }

  abort(reason) {
    if (this.closed || this.finished) return;
    this.ready.resolve();
    this.fail(new Error(reason));
    void this.close();
  }

  close() {
    return this.closing ??= this.cleanup();
  }

  async cleanup() {
    this.closed = true;
    clearTimeout(this.timer);
    const stop = setTimeout(() => this.ws?.close(), 1000);
    if (this.guid && !this.finished) await this.send('Browser.cancelDownload', { guid: this.guid }).catch(() => {});
    await this.send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {});
    clearTimeout(stop);
    this.ws?.close();
    if (this.folder) await rm(this.folder, { recursive: true, force: true, maxRetries: 3 });
  }
}
