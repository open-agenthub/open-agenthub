import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { BrowserSession } from '../agent-runtime/browser/session.mjs';

function run(session, { action, url, ref, transferId, text, submit, format, fullPage, part, tab, index }) {
  const validUrl = value => typeof value === 'string' && value.length <= 4096;
  const validRef = typeof ref === 'string' && ref.length <= 64 && /^e\d+-\d+$/.test(ref);
  switch (action) {
    case 'snapshot': return session.snapshot();
    case 'navigate': if (validUrl(url)) return session.navigate(url); break;
    case 'downloadClick': if (validRef) return session.downloadClick(ref, transferId); break;
    case 'click': if (validRef) return session.click(ref); break;
    case 'focusField': if (validRef) return session.focusField(ref); break;
    case 'submitField': if (validRef) return session.submitField(ref); break;
    case 'type':
      if (validRef && typeof text === 'string' && text.length <= 32768 && typeof submit === 'boolean')
        return session.type(ref, text, submit);
      break;
    case 'screenshot':
      if (['png', 'jpeg'].includes(format) && typeof fullPage === 'boolean' &&
          // An agent started before the parts existed does not ask for one. It gets the whole page, as it expects.
          (part === undefined || (Number.isInteger(part) && part >= 1 && part <= 10_000)))
        return session.screenshot(format, fullPage, part);
      break;
    case 'tabs':
      if (['list', 'select', 'new', 'close'].includes(tab) && (url === undefined || validUrl(url)) &&
          (index === undefined || (Number.isInteger(index) && index >= 0 && index <= 50)))
        return session.tabs(tab, index, url);
  }
  throw new Error('browser_operation_failed');
}

const errors = new Set(['download_busy', 'browser_field_unclear', 'browser_text_not_entered', 'browser_text_unconfirmed', 'stale_browser_reference',
  'invalid_browser_url', 'invalid_tab_index', 'browser_context_unavailable', 'browser_picture_unchecked', 'browser_picture_too_large',
  'browser_picture_zoomed']);

// Each tool process has its own selected tab and revision numbers. Bound abandoned
// connections because a process can disappear without closing its session.
export class PageTools {
  clients = new Map();
  active = new AsyncLocalStorage();

  // Playwright may reject a promise after the request that created it has
  // returned. Keep the visible window and the other clients connected.
  guard(processEvents = process) {
    for (const event of ['unhandledRejection', 'uncaughtException']) {
      processEvents.on(event, () => {
        console.error('[browser-supervisor] ' + event);
        const client = this.active.getStore();
        if (!client || !this.clients.delete(client.id)) return;
        for (const fail of client.failures) fail();
        client.session.drop();
      });
    }
  }

  constructor(cdpEndpoint, readPage, downloads, takePicture) {
    this.backend = { readPage, downloads, takePicture, start: async () => ({ cdpEndpoint }) };
  }

  close() {
    for (const { session } of this.clients.values()) session.drop();
    this.clients.clear();
  }

  async uploadSite(session, field) {
    const frame = await field.ownerFrame();
    if (!frame || frame !== session.page.mainFrame()) throw new Error('stale_browser_reference');
    const url = new URL(frame.url());
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      throw new Error('browser_upload_https');
    return url.origin;
  }

  async accepts(field, count) {
    if (!await field.evaluate((input, several) =>
      input.isConnected && input.tagName === 'INPUT' && input.type === 'file' &&
      !input.matches(':disabled') && !input.hasAttribute('webkitdirectory') &&
      (!several || input.multiple), count > 1)) throw new Error('browser_upload_field');
  }

  // The label may open a hidden input. Intercept only this click and keep the
  // exact field handle for the owner decision, never replay the click later.
  async prepareUpload({ clientId, ref, count }) {
    const client = this.clients.get(clientId);
    if (!client || !Number.isInteger(count) || count < 1 || count > 10)
      throw new Error('browser_upload_field');
    const { session } = client;
    const control = session.refs.resolve(ref);
    const site = await this.uploadSite(session, control);
    if (!await control.evaluate(el => el.matches('input[type=file],button,label,[role=button],input[type=button]')))
      throw new Error('browser_upload_field');
    const { direct, label } = await session.readPage(session.page, async mask => {
      const details = await control.evaluate(element => ({
        direct: element.tagName === 'INPUT' && element.type === 'file',
        label: (element.getAttribute('aria-label') || element.innerText || element.labels?.[0]?.innerText ||
          element.getAttribute('name') || '').trim()
      }));
      return { direct: details.direct, label: mask(details.label, false, 300).slice(0, 300) };
    });
    let field = control;
    if (!direct) {
      const page = session.page;
      if (this.choosing || !await control.isVisible()) throw new Error('browser_upload_field');
      this.choosing = true;
      const chosen = Promise.withResolvers();
      const receive = chooser => chosen.resolve(chooser.element());
      page.on('filechooser', receive);
      const timer = setTimeout(() => chosen.reject(new Error('browser_upload_field')), 5000);
      try {
        [field] = await Promise.all([chosen.promise, control.click({ timeout: 5000, noWaitAfter: true })]);
      } finally {
        clearTimeout(timer);
        page.off('filechooser', receive);
        this.choosing = false;
      }
    }
    if (session.refs.resolve(ref) !== control || await this.uploadSite(session, field) !== site)
      throw new Error('stale_browser_reference');
    await this.accepts(field, count);
    const ticket = randomUUID();
    client.upload = { ticket, ref, field, site, count, expires: performance.now() + 30 * 60_000 };
    return { ticket, site, label };
  }

  async takeUpload({ clientId, ticket, site }, count) {
    const client = this.clients.get(clientId);
    const upload = client?.upload;
    if (!upload || ticket !== upload.ticket || site !== upload.site || count !== upload.count ||
        performance.now() >= upload.expires) throw new Error('stale_browser_reference');
    delete client.upload;
    client.session.refs.resolve(upload.ref);
    if (await this.uploadSite(client.session, upload.field) !== site) throw new Error('stale_browser_reference');
    await this.accepts(upload.field, count);
    return upload.field;
  }

  async handle(body) {
    const { action, clientId } = body;
    let client = this.clients.get(clientId);
    if (!client && action !== 'open') return { error: 'browser_connection_lost' };
    if (!client) {
      if (this.clients.size >= 8) {
        const [id, oldest] = this.clients.entries().next().value;
        this.clients.delete(id);
        oldest.session.drop();
      }
      const session = new BrowserSession(this.backend, chromium, (engine, endpoint) =>
        engine.connectOverCDP(endpoint, { timeout: 30_000, noDefaults: true, isLocal: true }));
      client = { id: randomUUID(), session, pending: new Set(), failures: new Set() };
      session.onDialog = () => { for (const notify of client.pending) notify(); };
    }
    const { id } = client;
    this.clients.delete(id);
    this.clients.set(id, client);
    return this.active.run(client, () => this.execute(client, body));
  }

  async execute({ id, session, pending, failures }, body) {
    let notify;
    let fail;
    const fault = new Promise(resolve => {
      fail = () => resolve({ error: 'browser_connection_lost' });
      failures.add(fail);
    });
    try {
      if (body.action === 'open') {
        return await Promise.race([fault, session.start().then(() => ({ clientId: id, pageVersion: 3 }))]);
      }
      // A click can wait on the very dialog that the caller needs to answer.
      const dialog = new Promise(resolve => {
        notify = () => resolve({ dialogPending: true });
        pending.add(notify);
      });
      return await Promise.race([fault, dialog, run(session, body).then(value => ({ value }))]);
    } catch (error) {
      if (!this.clients.has(id) || await session.recover()) return { error: 'browser_connection_lost' };
      if (error?.name === 'TimeoutError') return { error: 'browser_action_timeout' };
      return { error: errors.has(error?.message) ? error.message : 'browser_operation_failed' };
    } finally {
      failures.delete(fail);
      pending.delete(notify);
      if (!this.clients.has(id)) session.drop();
    }
  }
}
