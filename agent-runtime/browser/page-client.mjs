import { BrowserSession } from './session.mjs';

export class PageClient {
  constructor(backend, engine) {
    this.backend = backend;
    this.direct = new BrowserSession(backend, engine);
    this.direct.onDialog = () => this.onDialog?.();
  }

  start() {
    this.connecting ??= this.open().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async open() {
    const connection = await this.backend.start();
    let reply;
    try {
      reply = await this.backend.page({ action: 'open', clientId: this.clientId });
    } catch (error) {
      // Only negotiation with an older hub or browser may switch protocols.
      // An action whose reply was lost must never be repeated.
      if (error.message !== 'browser_backend_http_404') throw error;
      this.clientId = null;
      return this.direct.start(connection);
    }
    if (!reply?.clientId) throw new Error(reply?.error ?? 'browser_operation_failed');
    if (this.clientId === null) this.direct.drop();
    this.clientId = reply.clientId;
    return connection;
  }

  drop() {
    this.clientId = undefined;
    this.direct.drop();
  }

  recover() { return this.direct.recover(); }
  status() { return this.backend.status(); }
  stop() { this.drop(); return this.backend.stop(); }

  async call(body, legacy) {
    if (this.clientId === undefined) await this.start();
    if (this.clientId === null) return legacy(this.direct);
    let reply;
    try { reply = await this.backend.page({ ...body, clientId: this.clientId }); }
    catch (error) { this.drop(); throw error; }
    if (reply.dialogPending) {
      this.onDialog?.();
      return {};
    }
    if (reply.error === 'browser_connection_lost') this.drop();
    if (reply.error) throw new Error(reply.error);
    return reply.value;
  }

  async typeSecret(ref, name, submit = false) {
    if (!this.clientId) throw new Error('browser_restart_needed');
    await this.call({ action: 'focusField', ref });
    const { site } = await this.backend.typeSecret(name);
    if (submit) await this.call({ action: 'submitField', ref });
    return { typed: ref, secret: name, site, submitted: submit };
  }

  snapshot() { return this.call({ action: 'snapshot' }, s => s.snapshot()); }
  navigate(url) { return this.call({ action: 'navigate', url }, s => s.navigate(url)); }
  click(ref) { return this.call({ action: 'click', ref }, s => s.click(ref)); }
  type(ref, text, submit) { return this.call({ action: 'type', ref, text, submit }, s => s.type(ref, text, submit)); }
  screenshot(format, fullPage) {
    return this.call({ action: 'screenshot', format, fullPage }, s => s.screenshot(format, fullPage));
  }
  tabs(tab, index, url) { return this.call({ action: 'tabs', tab, index, url }, s => s.tabs(tab, index, url)); }
}
