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
    this.connection = connection;
    await this.connectPage();
    return connection;
  }

  async connectPage(direct = false) {
    try {
      return await (direct ? this.direct.start(this.connection) : this.negotiate());
    } catch (error) {
      // A stopped browser or a replacement needs a fresh address on the next call.
      this.drop();
      throw error;
    }
  }

  async negotiate() {
    let reply;
    try {
      reply = await this.backend.page({ action: 'open', clientId: this.clientId });
    } catch (error) {
      if (error.message !== 'browser_backend_http_404') throw error;
      if (this.protectedPages) throw new Error('browser_text_unavailable');
      this.mixed = true;
      this.clientId = null;
      return this.direct.start(this.connection);
    }
    if (!reply?.clientId) throw new Error(reply?.error ?? 'browser_operation_failed');
    if (this.protectedPages && reply.pageVersion !== 3) throw new Error('browser_text_unavailable');
    this.protectedPages = reply.pageVersion === 3;
    this.clientId = reply.clientId;
  }

  drop() {
    this.connection = undefined;
    this.clientId = undefined;
    this.directRefs = false;
    this.direct.drop();
  }

  recover() { return this.direct.recover(); }
  status() { return this.backend.status(); }
  stop() { this.drop(); return this.backend.stop(); }
  async blocked(kind) {
    const answer = await this.backend.blocked(kind, this.clientId || undefined);
    this.drop();
    return answer;
  }

  async call(body, legacy) {
    // A reference belongs to the connection that took the snapshot. Never
    // resolve its number in a different connection, even during a rolling update.
    if (body.ref && this.directRefs) return legacy(this.direct);
    if (this.clientId === undefined) await this.start();
    else if (!this.clientId) await this.connectPage();
    const fallback = async () => {
      if (body.action === 'downloadClick') throw new Error('browser_download_update');
      if (this.protectedPages) throw new Error('browser_text_unavailable');
      this.mixed = true;
      if (body.ref) throw new Error('stale_browser_reference');
      await this.connectPage(true);
      this.directRefs = body.action === 'snapshot';
      return legacy(this.direct);
    };
    if (!this.clientId) return fallback();
    let reply;
    try { reply = await this.backend.page({ ...body, clientId: this.clientId }); }
    catch (error) {
      // Only a missing hub route means the action never ran. The hub maps
      // errors from the browser itself to a different status.
      if (error.message === 'browser_backend_http_404') return fallback();
      this.drop();
      throw error;
    }
    if (body.action === 'snapshot' || body.action === 'navigate' || body.action === 'tabs' && body.tab !== 'list')
      this.directRefs = false;
    if (reply.dialogPending) {
      this.onDialog?.();
      return {};
    }
    if (reply.error === 'browser_connection_lost') this.drop();
    if (body.action === 'downloadClick' && reply.error === 'browser_operation_failed')
      throw new Error('browser_download_update');
    if (reply.error) throw new Error(reply.error);
    return reply.value;
  }

  async typeSecret(ref, name, submit = false) {
    if (!this.clientId || !this.protectedPages || this.directRefs || this.mixed) throw new Error('browser_restart_needed');
    if (!(await this.call({ action: 'focusField', ref }))?.focused) throw new Error('browser_field_unclear');
    const { site } = await this.backend.typeSecret(name);
    if (submit) await this.call({ action: 'submitField', ref });
    return { typed: ref, secret: name, site, submitted: submit };
  }

  snapshot() { return this.call({ action: 'snapshot' }, s => s.snapshot()); }
  navigate(url) { return this.call({ action: 'navigate', url }, s => s.navigate(url)); }
  click(ref, download = false) {
    if (!download) return this.call({ action: 'click', ref }, s => s.click(ref));
    // An older image must never turn a download request into an ordinary click.
    return this.call({ action: 'downloadClick', ref }, () => { throw new Error('browser_restart_needed'); });
  }
  type(ref, text, submit) { return this.call({ action: 'type', ref, text, submit }, s => s.type(ref, text, submit)); }
  screenshot(format = 'png', fullPage = false, part) {
    return this.call({ action: 'screenshot', format, fullPage, part }, s => s.screenshot(format, fullPage, part));
  }
  tabs(tab, index, url) { return this.call({ action: 'tabs', tab, index, url }, s => s.tabs(tab, index, url)); }
}
