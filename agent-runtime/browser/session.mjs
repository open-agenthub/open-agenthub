import { connectBrowser } from './connection.mjs';
import { SnapshotRefs, accessibilitySnapshot } from './snapshot.mjs';

// How long a failed action waits for the browser to answer a plain Browser.getVersion before it
// treats the connection as gone. A browser pod that disappears without closing its sockets
// leaves the WebSocket open with nobody behind it, and Playwright still reports it connected.
const PROBE_TIMEOUT_MS = 5_000;

const FILL_TIMEOUT_MS = 10_000;
// Editors that render on their own schedule show the text a moment later.
const EDITOR_SETTLE_MS = 2_000;

// Selects a text field and types into it in one step (docs/browser-reliability.md), with the same
// selection, focus and events as Playwright's fill except beforeinput, which execCommand does not
// send. Rich editors build on that event and keep fill, followed by a look whether the text arrived.
async function fillField(field, value) {
  // What fill waits for; a read-only or disabled field runs into the same timeout.
  const deadline = Date.now() + FILL_TIMEOUT_MS;
  for (const state of ['visible', 'editable'])
    await field.waitForElementState(state, { timeout: Math.max(1, deadline - Date.now()) });
  const outcome = await field.evaluate(typeInOneStep, value);
  if (outcome === 'typed') return;
  if (outcome === 'failed') throw new Error('browser_text_not_entered');
  await field.fill(value, { timeout: FILL_TIMEOUT_MS });
  if (outcome === 'editor') {
    try { await field.evaluate(waitForText, [value, EDITOR_SETTLE_MS]); }
    catch { throw new Error('browser_text_not_entered'); }
  }
}

// Runs in the page.
function typeInOneStep(element, value) {
  if (!element.isConnected) return 'failed';
  if (element.isContentEditable) return 'editor';
  const input = element.nodeName.toLowerCase() === 'input';
  if (!input && element.nodeName.toLowerCase() !== 'textarea') return 'other';
  if (input && !['text', 'email', 'number', 'password', 'search', 'tel', 'url'].includes(element.type)) return 'other';
  if (input && element.type === 'number') {
    value = value.trim();
    // fill has the error for this.
    if (isNaN(Number(value))) return 'other';
  }
  // Nothing to insert: fill presses Delete.
  if (!value) return 'other';
  if (input) element.select();
  else element.setSelectionRange(0, element.value.length);
  element.focus();
  // Acts on this document only. False when it has no field in use that takes text.
  return document.execCommand('insertText', false, value) ? 'typed' : 'failed';
}

// Runs in the page. Editors turn quotes, line breaks and Markdown into something else, so the longest
// word stands for the text, which arrives as a whole or not at all.
async function waitForText(element, [value, patience]) {
  const word = (value.match(/[\p{L}\p{N}]+/gu) ?? []).reduce((longest, next) => next.length > longest.length ? next : longest, '');
  const deadline = Date.now() + patience;
  while (!element.textContent.includes(word)) {
    if (Date.now() > deadline) throw new Error('not there');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

export class BrowserSession {
  constructor(backend, engine, connect = connectBrowser, probeTimeoutMs = PROBE_TIMEOUT_MS) {
    this.backend = backend;
    this.probeTimeoutMs = probeTimeoutMs;
    this.engine = engine;
    this.connect = connect;
    this.browser = null;
    this.endpoint = null;
    this.context = null;
    this.page = null;
    this.connecting = null;
    this.refs = new SnapshotRefs();
  }

  // Concurrent tool calls share one connection attempt; two would leave the loser's connection
  // open and its page unwatched.
  start() {
    this.connecting ??= this.#start().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async #start() {
    const connection = await this.backend.start();
    // A replaced browser pod comes back on a new address. The old connection can still look
    // connected, so the endpoint decides, not isConnected().
    if (this.browser?.isConnected() && this.endpoint === connection.cdpEndpoint) return connection;
    this.drop();
    const browser = await this.connect(this.engine, connection.cdpEndpoint);
    // Only the default context is the window the viewer sees. A context of our own would open a
    // second window over it (#236).
    const context = browser.contexts()[0];
    if (!context) {
      browser.close().catch(() => undefined);
      throw new Error('browser_context_unavailable');
    }
    browser.on('disconnected', () => { if (this.browser === browser) this.drop(); });
    this.browser = browser;
    this.endpoint = connection.cdpEndpoint;
    // A second CDP client without a listener would auto-dismiss even while the
    // supervisor is waiting for the viewer. Only the supervisor answers.
    context.on('dialog', () => this.onDialog?.());
    this.context = context;
    this.page = context.pages().at(-1) ?? await context.newPage();
    this.#watch(this.page);
    return connection;
  }

  // Forgets the connection so the next call connects again. Closing a CDP connection only
  // disconnects; Chromium keeps running. Not awaited: on a dead socket it may never settle.
  drop() {
    const browser = this.browser;
    this.browser = null;
    this.endpoint = null;
    this.context = null;
    this.page = null;
    this.refs.advanceRevision();
    browser?.close().catch(() => undefined);
  }

  // After a failed action: is the browser still answering? If not, the connection is dropped and
  // the caller learns that the browser, not its action, was the problem.
  async recover() {
    const browser = this.browser;
    if (!browser) return false;
    let timer;
    try {
      await Promise.race([
        (async () => {
          const session = await browser.newBrowserCDPSession();
          try { await session.send('Browser.getVersion'); }
          finally { await session.detach().catch(() => undefined); }
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('probe timed out')), this.probeTimeoutMs); })
      ]);
      return false;
    } catch {
      if (this.browser === browser) this.drop();
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  status() { return this.backend.status(); }

  async stop() {
    this.drop();
    return this.backend.stop();
  }

  async navigate(url) {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('invalid_browser_url');
    const page = await this.#activePage();
    await page.goto(parsed.toString(), { waitUntil: 'domcontentloaded', timeout: 30_000 });
    return { url: page.url(), title: await page.title() };
  }

  async snapshot() {
    return accessibilitySnapshot(await this.#activePage(), this.refs);
  }

  async click(ref) {
    const locator = this.refs.resolve(ref);
    const page = await this.#activePage();
    await locator.click({ timeout: 10_000 });
    return { clicked: ref, url: page.url() };
  }

  async type(ref, value, submit = false) {
    const locator = this.refs.resolve(ref);
    await this.#activePage();
    await fillField(locator, value);
    if (submit) await locator.press('Enter');
    return { typed: ref, submitted: submit };
  }

  async screenshot(format = 'png', fullPage = false) {
    const data = await (await this.#activePage()).screenshot({
      type: format, fullPage, timeout: 20_000
    });
    return { data: data.toString('base64'), mimeType: `image/${format === 'jpeg' ? 'jpeg' : 'png'}` };
  }

  async tabs(action, index, url) {
    await this.#activePage();
    if (action === 'select') {
      const pages = this.context.pages();
      if (!Number.isInteger(index) || !pages[index]) throw new Error('invalid_tab_index');
      this.page = pages[index];
      await this.page.bringToFront();
      this.refs.advanceRevision();
    } else if (action === 'new') {
      this.page = await this.context.newPage();
      this.#watch(this.page);
      this.refs.advanceRevision();
      if (url) await this.navigate(url);
    } else if (action === 'close') {
      const pages = this.context.pages();
      if (!Number.isInteger(index) || !pages[index]) throw new Error('invalid_tab_index');
      await pages[index].close();
      this.page = this.context.pages().at(-1) ?? await this.context.newPage();
      this.#watch(this.page);
      this.refs.advanceRevision();
    }
    const pages = this.context.pages();
    return Promise.all(pages.map(async (page, tabIndex) => ({
      index: tabIndex, active: page === this.page, title: await page.title(), url: page.url()
    })));
  }

  async #activePage() {
    if (!this.browser?.isConnected()) await this.start();
    if (this.page?.isClosed()) {
      this.page = this.context.pages().at(-1) ?? await this.context.newPage();
      this.#watch(this.page);
      this.refs.advanceRevision();
    }
    // Chromium stops animation frames in a background tab, and Playwright waits on them to see
    // an element hold still, so every click there ran into its timeout (#237). A popup, a
    // target=_blank link or the viewer switching tabs puts the agent's page there. In front, it
    // is also the tab the viewer sees the agent working in.
    await this.page.bringToFront();
    return this.page;
  }

  #watch(page) {
    if (page.__agenthubWatched) return;
    Object.defineProperty(page, '__agenthubWatched', { value: true });
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) this.refs.advanceRevision();
    });
  }
}
