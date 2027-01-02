import { randomUUID } from 'node:crypto';
import { constants, mkdtempSync } from 'node:fs';
import { open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const LIMIT = 50 * 1024 * 1024;
const header = (headers, name) => headers?.find(h => h.name.toLowerCase() === name)?.value || '';

export function filename(value, fallback, mask = text => text) {
  let name = mask(value || fallback);
  try { name = mask(decodeURIComponent(name)); } catch { /* use the literal name */ }
  return Array.from(name.split(/[\\/]/).pop().normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '_').replace(/^\.+|[. ]+$/g, '').trim()).slice(-120).join('') || 'download';
}

function documentFile({ request, responseHeaders, responseStatusCode }, mask) {
  if (responseStatusCode !== 200 || !/^https?:/.test(request.url)) return null;
  const url = new URL(request.url);
  const disposition = mask(header(responseHeaders, 'content-disposition'), url.origin);
  const mime = header(responseHeaders, 'content-type').split(';')[0].trim().toLowerCase();
  if (!/^attachment\b/i.test(disposition) &&
      !['application/pdf', 'application/octet-stream', 'application/zip', 'text/csv'].includes(mime)) return null;
  const encoded = /;\s*filename\*=utf-8''([^;]+)/i.exec(disposition);
  const plain = /;\s*filename=(?:"([^"]+)"|([^;]+))/i.exec(disposition);
  let name = filename(encoded?.[1] || plain?.[1] || plain?.[2], url.pathname, text => mask(text, url.origin));
  if (mime === 'application/pdf' && !name.toLowerCase().endsWith('.pdf')) name += '.pdf';
  return { name, site: url.origin, size: Number(header(responseHeaders, 'content-length')) };
}

// One short-lived browser connection per click. Auto-attach pauses a new tab before
// its first request, including the case where the PDF viewer would replace the page.
export class Download {
  pending = new Map();
  next = 0;
  targets = new Map();
  downloadPopups = new Set();
  previewTabs = new Set();
  frames = new Map();
  children = new Map();
  closingUntil = 0;
  portals = new Map();
  discarded = 0;
  ready = Promise.withResolvers();

  constructor({ directory = '/downloads', limit = LIMIT, startMs = 60000, transferMs = 120000 } = {}) {
    Object.assign(this, { directory, limit, startMs, transferMs });
  }

  mask = text => text;

  allow() {
    return this.policy.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName', downloadPath: this.folder, eventsEnabled: true
    });
  }

  async arm(endpoint, page, save, fail = this.fail) {
    if (this.closed) throw new Error('interrupted');
    this.save = save;
    this.fail = fail;
    const cdp = await page.context().newCDPSession(page);
    try {
      this.source = (await cdp.send('Target.getTargetInfo')).targetInfo.targetId;
      this.site = new URL(page.url()).origin;
      if (!/^https?:/.test(this.site)) throw new Error('invalid_browser_url');
    } finally { await cdp.detach(); }
    if (this.closed) throw new Error('interrupted');
    // Publish the folder in the same turn that creates it, before cleanup can see it.
    this.folder = mkdtempSync(join(this.directory, 'click-'));
    const version = await (await fetch(endpoint + '/json/version', { signal: AbortSignal.timeout(3000) })).json();
    if (this.closed) throw new Error('interrupted');
    const ws = this.ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onclose = () => reject(new Error('interrupted'));
      ws.onerror = () => reject(new Error('interrupted'));
    });
    ws.onmessage = ({ data }) => this.event(JSON.parse(data)).catch(() => this.abort('interrupted'));
    ws.onclose = () => {
      for (const p of this.pending.values()) p.reject(new Error('interrupted'));
      this.pending.clear();
      this.abort('interrupted');
    };
    this.deadline(5000, 'interrupted');
    if (!this.policy) {
      this.policy = await page.context().browser().newBrowserCDPSession();
      this.ownPolicy = true;
    }
    this.listeners = ['Browser.downloadWillBegin', 'Browser.downloadProgress'].map(method => {
      const listener = params => this.event({ method, params }).catch(() => this.abort('interrupted'));
      this.policy.on(method, listener);
      return [method, listener];
    });
    await this.allow();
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

  forgetClick(frameId, removed = false) {
    if (this.clicked !== frameId || this.claimed) return;
    this.clicked = undefined;
    // A closing dialog can remove itself just before the parent starts the
    // export. Keep already started navigations, regardless of response time.
    this.closingUntil = removed ? performance.now() + 250 : 0;
    if (!removed) this.children.clear();
  }

  async observePortal(sessionId) {
    await this.send('Page.enable', {}, sessionId);
    // Chromium can put an embedded portal in a separate process. Attach only
    // under the selected page, where the parent session establishes ownership.
    await this.send('Target.setAutoAttach', { autoAttach: true, flatten: true,
      waitForDebuggerOnStart: false, filter: [{ type: 'iframe' }] }, sessionId);
    const { frameTree } = await this.send('Page.getFrameTree', {}, sessionId);
    const observe = async tree => {
      await Promise.all([this.observeFrame(sessionId, tree.frame.id),
        ...(tree.childFrames ?? []).map(frame => observe(frame).catch(() => {}))]);
    };
    await observe(frameTree);
  }

  async observeFrame(sessionId, frameId) {
    // Listen in the frame that receives the trusted click, including embedded portals.
    const { executionContextId } = await this.send('Page.createIsolatedWorld',
      { frameId, worldName: 'agenthub-download' }, sessionId);
    const frame = { sessionId, executionContextId };
    this.frames.set(frameId, frame);
    await this.send('Runtime.addBinding', { name: this.binding, executionContextId }, sessionId);
    const { exceptionDetails, result } = await this.send('Runtime.evaluate', {
      contextId: executionContextId,
      expression: `addEventListener('click', event => { if (event.isTrusted) ${this.binding}(location.origin); }, { capture: true, signal: AbortSignal.timeout(60000) }); navigator.pdfViewerEnabled`
    }, sessionId);
    if (exceptionDetails) throw new Error('interrupted');
    frame.viewer = result.value === true;
  }

  async savePreview(frame) {
    // Only the committed document identifies the PDF the viewer actually opened.
    if (this.claimed || this.preview || !this.clicked || !this.children.has(frame.id)) return;
    if (frame.url === 'about:blank' || !this.previewTabs.delete(frame.id)) return;
    if (frame.unreachableUrl?.startsWith('blob:')) return this.abort('page_generated_file');
    if (!frame.url.startsWith('blob:') || frame.mimeType !== 'application/pdf') return;
    const source = this.frames.get(this.clicked);
    if (!source || !/^https?:/.test(this.clickSite) || new URL(frame.url).origin !== this.clickSite)
      return this.abort('page_generated_file');
    this.preview = frame.url;
    // The URL belongs to the opener's browser context. Let Chromium open that
    // exact object as a download, without passing its bytes through page script.
    const { exceptionDetails } = await this.send('Runtime.callFunctionOn', {
      executionContextId: source.executionContextId,
      functionDeclaration: `function(url) {
        const link = document.createElement('a');
        link.download = 'document.pdf';
        link.href = url;
        link.click();
      }`,
      arguments: [{ value: frame.url }]
    }, source.sessionId);
    if (exceptionDetails) return this.abort('page_generated_file');
    if (!this.claimed) this.deadline(3000, 'page_generated_file');
  }

  async event({ id, result, error, method, params, sessionId }) {
    if (id) {
      const p = this.pending.get(id);
      this.pending.delete(id);
      if (error) p.reject(new Error('browser_download_failed'));
      else p.resolve(result);
    } else if (this.closed || this.finished) return;
    else if (method === 'Runtime.bindingCalled' && params.name === this.binding) {
      const match = [...this.frames].find(([, frame]) => frame.sessionId === sessionId &&
        frame.executionContextId === params.executionContextId);
      if (!match || this.claimed || this.preview) return;
      if (this.clicked && !this.viewer) return this.abort('download_not_started');
      this.clicked = match[0];
      this.closingUntil = 0;
      this.clickSite = /^https?:/.test(params.payload) ? new URL(params.payload).origin : this.site;
      this.children.clear();
    } else if (method.startsWith('Page.') && this.targets.get(sessionId) !== this.source && !this.portals.has(sessionId)) {
      // Popup events never extend a later click's set of eligible frames.
      if (method === 'Page.frameNavigated' && params.frame.id === this.targets.get(sessionId))
        await this.savePreview(params.frame);
    } else if (method === 'Page.frameStartedNavigating' && !this.claimed) {
      // A replacement in the same target starts a new loader. Redirects of
      // the original navigation can still deliver its file after the dialog closes.
      const { frameId, loaderId } = params;
      if (this.clicked || performance.now() < this.closingUntil) this.children.set(frameId, loaderId);
      else if (!loaderId || this.children.get(frameId) !== loaderId) this.children.delete(frameId);
    } else if (method === 'Page.frameNavigated' && (params.frame.parentId || this.portals.has(sessionId)) && this.binding) {
      // A frame ID survives navigation. Only the document that received the
      // click can pass it on to another frame. An attachment never commits.
      this.forgetClick(params.frame.id);
      this.children.delete(params.frame.id);
      this.frames.delete(params.frame.id);
      // An unrelated frame may already be gone by the time its event arrives.
      await this.observeFrame(sessionId, params.frame.id).catch(() => {});
    } else if (method === 'Page.frameDetached') {
      // A process swap can keep the same frame through an attachment response.
      if (params.reason !== 'swap') {
        this.forgetClick(params.frameId, true);
        this.children.delete(params.frameId);
      }
      if (this.frames.get(params.frameId)?.sessionId === sessionId) this.frames.delete(params.frameId);
    } else if (method === 'Target.detachedFromTarget' && this.portals.delete(params.sessionId)) {
      this.targets.delete(params.sessionId);
      for (const [id, frame] of this.frames)
        if (frame.sessionId === params.sessionId) this.frames.delete(id);
    } else if (method === 'Page.frameNavigated' && params.frame.id === this.source && !this.claimed) {
      this.abort('download_not_started');
    } else if (method === 'Target.attachedToTarget') {
      const { targetInfo, sessionId: child, waitingForDebugger } = params;
      const source = targetInfo.targetId === this.source;
      try {
        if (targetInfo.type === 'iframe' && this.targets.has(sessionId)) {
          this.targets.set(child, targetInfo.targetId);
          const ready = this.send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Response' }] }, child)
            .then(() => this.observePortal(child)).catch(() => {});
          this.portals.set(child, ready);
          await ready;
        } else if (source || (this.clicked && waitingForDebugger && targetInfo.openerId === this.source &&
            (targetInfo.openerFrameId ?? this.source) === this.clicked)) {
          this.targets.set(child, targetInfo.targetId);
          const patterns = [{ resourceType: 'Document', requestStage: 'Response' }];
          // A popup can still be waiting for its first response when the user cancels.
          if (!source) {
            if (this.frames.get(this.clicked)?.viewer) this.previewTabs.add(targetInfo.targetId);
            this.children.set(targetInfo.targetId, null);
            patterns.push({ resourceType: 'Document', requestStage: 'Request' });
          }
          await this.send('Fetch.enable', { patterns }, child);
          // A new tab can defer Page.enable until the debugger releases it.
          if (this.previewTabs.has(targetInfo.targetId))
            void this.send('Page.enable', {}, child).catch(() => this.previewTabs.delete(targetInfo.targetId));
          if (source) {
            this.binding = 'click_' + randomUUID().replaceAll('-', '');
            await this.observePortal(child);
            await Promise.all(this.portals.values());
            this.ready.resolve();
          }
        }
      } finally {
        if (waitingForDebugger) await this.send('Runtime.runIfWaitingForDebugger', {}, child);
      }
    } else if (method === 'Fetch.requestPaused') {
      const { requestId, frameId } = params;
      const allowed = !this.preview && (this.clicked === frameId || this.children.has(frameId));
      const file = allowed && this.targets.has(sessionId) && documentFile(params, this.mask);
      if (!file && params.responseStatusCode >= 200 && params.responseStatusCode < 300 &&
          (this.portals.has(sessionId) || frameId !== this.targets.get(sessionId)))
        this.children.delete(frameId);
      if (!this.portals.has(sessionId) && frameId !== this.source && frameId === this.targets.get(sessionId) && /^https?:/.test(params.request.url)) {
        if (file || !params.responseStatusCode) this.downloadPopups.add(frameId);
        else this.downloadPopups.delete(frameId);
      }
      if (!file) return this.send('Fetch.continueRequest', { requestId }, sessionId);
      if (!this.claim(file) || this.closed)
        return this.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, sessionId);
      this.expected = { frameId, url: params.request.url, file,
        length: header(params.responseHeaders, 'content-encoding') ? null : header(params.responseHeaders, 'content-length') };
      // Chromium validates the end of the original response, including chunk framing.
      // An attachment also bypasses the inline PDF viewer without replaying a POST.
      await this.allow();
      const responseHeaders = params.responseHeaders.filter(h => h.name.toLowerCase() !== 'content-disposition');
      responseHeaders.push({ name: 'Content-Disposition', value: 'attachment' });
      await this.send('Fetch.continueResponse', { requestId, responseCode: params.responseStatusCode, responseHeaders }, sessionId);
    } else if (method === 'Browser.downloadWillBegin') {
      const { frameId, guid, suggestedFilename, url } = params;
      const site = /^https?:/.test(url) ? new URL(url).origin : this.clickSite;
      const expected = this.expected;
      if (this.preview && (url !== this.preview || frameId !== this.clicked))
        return this.send('Browser.cancelDownload', { guid });
      const file = expected?.file ?? { name: filename(suggestedFilename, 'download', text => this.mask(text, site)), site };
      if ((!this.clicked && !this.children.has(frameId)) || !/^[a-f0-9-]{36}$/i.test(guid) || (expected
        ? expected.frameId !== frameId || expected.url !== url || this.guid
        : (this.clicked !== frameId && !this.children.has(frameId)) || !this.claim(file))) {
        if (expected && this.guid) this.discarded++;
        return this.send('Browser.cancelDownload', { guid });
      }
      this.guid = guid;
      this.file = file;
    } else if (method === 'Browser.downloadProgress' && params.guid === this.guid && this.guid) {
      if (params.state !== 'inProgress') this.ended = true;
      if (params.totalBytes > this.limit || params.receivedBytes > this.limit) return this.abort('too_large');
      if (params.receivedBytes && !this.started) {
        this.started = true;
        this.deadline(this.transferMs, 'download_timeout');
      }
      if (params.state === 'canceled') return this.abort(this.preview ? 'page_generated_file' : 'interrupted');
      if (params.state !== 'completed') return;
      // A compatibility client may have changed the download folder. Only the
      // browser-generated ID inside this click's private folder is eligible.
      if (this.expected?.length && Number(this.expected.length) !== params.receivedBytes)
        return this.abort('interrupted');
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

  claim(file) {
    if (this.claimed) { this.discarded++; return false; }
    this.claimed = true;
    this.onClaim?.(file);
    if (file.size > this.limit) { this.abort('too_large'); return false; }
    return true;
  }

  async closeEmptyPopups() {
    // Some browser versions leave an uncommitted attachment tab behind.
    // Later clients wait for its first document when they reconnect.
    for (const targetId of this.downloadPopups) {
      this.downloadPopups.delete(targetId);
      const info = await this.policy.send('Target.getTargetInfo', { targetId }).catch(() => null);
      if (info?.targetInfo.url === '' && info.targetInfo.openerId === this.source)
        await this.policy.send('Target.closeTarget', { targetId }).catch(() => {});
    }
  }

  async finish(file, handle, size) {
    if (!size) return this.abort('empty_file');
    if (size > this.limit) return this.abort('too_large');
    // Chromium can deliver multiple download events from a single handler.
    await new Promise(resolve => setTimeout(resolve, 300));
    await this.closeEmptyPopups();
    if (this.closed) return;
    await this.save({ ...file, size, discarded: this.discarded }, handle.createReadStream({ start: 0, autoClose: false }));
    this.finished = true;
    clearTimeout(this.timer);
  }

  abort(reason) {
    if (this.closed || this.finished) return;
    this.ready.resolve();
    this.fail(new Error(reason));
    void this.close().catch(() => {});
  }

  close() {
    return this.closing ??= this.cleanup();
  }

  async cleanup() {
    this.closed = true;
    clearTimeout(this.timer);
    const stop = setTimeout(() => this.ws?.close(), 1000);
    let cancelled;
    if (this.guid && !this.ended) {
      // Chromium can still be opening its staging directory when it reports the size.
      const end = Promise.withResolvers();
      const progress = event => {
        if (event.guid === this.guid && event.state !== 'inProgress') end.resolve();
      };
      this.policy.on('Browser.downloadProgress', progress);
      const timeout = setTimeout(end.resolve, 1000);
      void this.policy.send('Browser.cancelDownload', { guid: this.guid }).catch(() => {});
      cancelled = end.promise.then(() => {
        clearTimeout(timeout);
        this.policy.off('Browser.downloadProgress', progress);
      });
    }
    for (const [method, listener] of this.listeners ?? []) this.policy.off(method, listener);
    await this.policy?.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true }).catch(() => {});
    await this.closeEmptyPopups();
    if (cancelled) {
      await cancelled;
      // The file worker can still create an empty parent after cancellation.
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    if (this.ownPolicy) await this.policy.detach().catch(() => {});
    clearTimeout(stop);
    this.ws?.close();
    if (this.folder) await rm(this.folder, { recursive: true, force: true }).catch(error => {
      if (!this.onCleanupError) throw error;
      this.onCleanupError(error);
    });
  }
}

// A browser has one download policy, shared by every tab and tool connection.
export class BrowserDownloads {
  constructor(supervisor, directory) {
    this.host = supervisor;
    this.directory = directory ?? '/downloads';
  }

  async stageEntries() {
    // The staging volume can outlive a supervisor process in the same pod.
    return readdir(this.directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
  }

  scheduleCleanup() {
    if (this.timer || this.stopped) return;
    if (this.sweeping) {
      this.pendingCleanup = true;
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.clearStage();
    }, 1000).unref();
  }

  retryCleanup(error) {
    if (!this.warned) console.warn('Download cleanup will retry', error.code);
    this.warned = true;
    this.scheduleCleanup();
  }

  async clearStage() {
    // An arm must not queue behind a busy filesystem or a previous sweep.
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      for (const entry of await this.stageEntries()) {
        if (!entry.isDirectory() || !/^click-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
        const folder = join(this.directory, entry.name);
        // The active transfer may have changed during listing or the last removal.
        if (folder === this.active?.capture.folder) continue;
        await this.removeFolder(folder).catch(error => this.retryCleanup(error));
      }
    } catch (error) {
      this.retryCleanup(error);
    } finally {
      this.sweeping = false;
      if (this.pendingCleanup || Date.now() < this.cleanupUntil) this.scheduleCleanup();
      this.pendingCleanup = false;
      if (!this.timer) this.warned = false;
    }
  }

  removeFolder(folder) {
    return rm(folder, { recursive: true, force: true });
  }

  async watch(browser) {
    await this.clearStage();
    const client = this.policy = await browser.newBrowserCDPSession();
    client.on('Browser.downloadWillBegin', () => {
      if (this.active || Date.now() < this.nextNotice) return;
      this.nextNotice = Date.now() + 3000;
      void this.post('missed').catch(() => {});
    });
    await client.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
  }

  async post(path, file, body, signal) {
    const { preparationUrl, token } = this.host;
    const url = new URL('downloads/' + path, preparationUrl);
    const headers = { 'X-Browser-Token': token };
    if (file) {
      headers['Content-Length'] = String(file.size);
      headers['Content-Type'] = 'application/octet-stream';
      headers['X-Download-Info'] = Buffer.from(JSON.stringify(file)).toString('base64');
    }
    const response = await this.host.fetch(url.href, {
      method: 'POST', headers, body, duplex: 'half', redirect: 'error',
      signal: signal ?? AbortSignal.timeout(3000)
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('download_failed');
  }

  async start(page, id, click) {
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || !this.host.token || !this.host.preparationUrl)
      throw new Error('browser_operation_failed');
    if (this.active) throw new Error('download_busy');
    const capture = new Download({ directory: this.directory });
    capture.onCleanupError = error => this.retryCleanup(error);
    capture.viewer = !click;
    capture.policy = this.policy;
    capture.mask = (text, site) => {
      for (const origin of new Set([site, capture.clickSite, capture.site]))
        text = this.host.pageText.filename(origin, text);
      return text;
    };
    const controller = new AbortController();
    const active = this.active = { capture, id, viewer: !click };
    const cleanup = async () => {
      await capture.close();
      if (active !== this.active) return;
      this.active = undefined;
      // Chromium's file worker can recreate a cancelled file after close.
      this.cleanupUntil = Date.now() + 10000;
      this.scheduleCleanup();
    };
    let announced = Promise.resolve();
    let metadata;
    capture.onClaim = file => {
      const mask = this.host.pageText.forOrigin(file.site);
      const name = file.name;
      metadata = { name, site: mask(file.site, true) };
      // The final callback is authoritative if this progress notification was lost.
      announced = this.post(id + '/started', { ...metadata, size: 0, discarded: 0 }).catch(() => {});
    };
    // A viewer can cancel while the previous folder is still being removed.
    capture.fail = error => {
      controller.abort();
      void announced.then(() => this.post(id + '/fail/' + error.message)).catch(() => {});
      void cleanup().catch(() => {});
    };
    const save = async (file, stream) => {
      await announced;
      await this.post(id, { ...file, ...metadata }, stream, controller.signal);
      // The response handler must release the file descriptor before cleanup.
      setImmediate(() => void cleanup().catch(() => {}));
    };
    try {
      // Chromium may finish cancelling a previous download after the slot was released.
      await this.clearStage();
      if (capture.closed) throw new Error('interrupted');
      await capture.arm(this.host.cdpUrl, page, save);
      if (click) await click();
      return { transferId: id };
    } catch (error) {
      capture.abort('interrupted');
      throw error;
    }
  }

  async viewer({ action, transferId }) {
    try {
      if (action === 'cancelDownload') {
        if (!this.active?.viewer || this.active.id !== transferId || this.active.capture.claimed)
          return { error: 'download_not_armed' };
        await this.stop('cancelled');
        return { value: { cancelled: true } };
      }
      const pages = await this.host.frontPages();
      if (pages.length !== 1 || !pages[0]) return { error: 'browser_context_unavailable' };
      return { value: await this.start(pages[0], transferId) };
    } catch { return { error: this.active ? 'download_busy' : 'browser_operation_failed' }; }
  }

  async shutdown() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.stop();
  }

  async stop(reason = 'interrupted') {
    const capture = this.active?.capture;
    if (!capture) return;
    capture.abort(reason);
    await capture.close();
  }
}
