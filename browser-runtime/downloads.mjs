// A response stream keeps the original sign-in and request, including POST bodies.
// The page never supplies a local path, even if another client changes its download folder.
export class Download {
  pending = new Map();
  next = 0;
  targets = new Set();

  async arm(endpoint, page, save, fail) {
    this.save = save;
    this.fail = fail;
    const cdp = await page.context().newCDPSession(page);
    try {
      this.source = (await cdp.send('Target.getTargetInfo')).targetInfo.targetId;
    } finally { await cdp.detach(); }
    const version = await (await fetch(endpoint + '/json/version')).json();
    const ws = this.ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    ws.onmessage = ({ data }) => this.event(JSON.parse(data)).catch(fail);
    ws.onclose = () => {
      for (const p of this.pending.values()) p.reject(new Error('interrupted'));
      this.pending.clear();
    };
    this.ready = Promise.withResolvers();
    await this.send('Target.setAutoAttach', { autoAttach: true, flatten: true,
      waitForDebuggerOnStart: true, filter: [{ type: 'page' }] });
    await this.ready.promise;
  }

  send(method, params, sessionId) {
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
    } else if (method === 'Target.attachedToTarget') {
      const { targetInfo, sessionId: child, waitingForDebugger } = params;
      const source = targetInfo.targetId === this.source;
      try {
        if (source || (waitingForDebugger && targetInfo.openerId === this.source)) {
          this.targets.add(child);
          await this.send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Response' }] }, child);
          if (source) this.ready.resolve();
        }
      } finally {
        if (waitingForDebugger) await this.send('Runtime.runIfWaitingForDebugger', {}, child);
      }
    } else if (method === 'Fetch.requestPaused') {
      const { requestId, responseHeaders, responseStatusCode, request } = params;
      const header = name => responseHeaders?.find(h => h.name.toLowerCase() === name)?.value || '';
      if (!this.targets.has(sessionId) || responseStatusCode !== 200 || !/^application\/pdf\b/i.test(header('content-type'))) {
        return this.send('Fetch.continueRequest', { requestId }, sessionId);
      }
      try {
        const { stream } = await this.send('Fetch.takeResponseBodyAsStream', { requestId }, sessionId);
        await this.save({ name: new URL(request.url).pathname.split('/').pop() }, this.read(stream, sessionId));
      } finally {
        await this.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, sessionId);
      }
    }
  }

  async *read(handle, sessionId) {
    for (;;) {
      const { data, base64Encoded, eof } = await this.send('IO.read', { handle, size: 65536 }, sessionId);
      if (data) yield Buffer.from(data, base64Encoded ? 'base64' : 'utf8');
      if (eof) return;
    }
  }

  close() { this.ws?.close(); }
}
