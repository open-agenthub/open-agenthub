import { connectBrowser } from './connection.mjs';
import { SnapshotRefs, accessibilitySnapshot } from './snapshot.mjs';

// How long a failed action waits for the browser to answer a plain Browser.getVersion before it
// treats the connection as gone. A browser pod that disappears without closing its sockets
// leaves the WebSocket open with nobody behind it, and Playwright still reports it connected.
const PROBE_TIMEOUT_MS = 5_000;

// In pixels of the picture. The agents' own programs make a higher one smaller, until nobody can read it (#1204).
const PART_HEIGHT = 2000;
// So that a line cut at the end of one part is whole in the next.
const PART_OVERLAP = 100;
// For a picture, and for the size of the page before it.
const PICTURE_MS = 20_000;
// On a field that got a secret, so that a screenshot covers it. On the element rather than in this
// process, which can start anew while the page stays.
const SECRET_MARK = 'data-agenthub-secret';
const FILL_TIMEOUT_MS = 10_000;
// Editors that render on their own schedule show the text a moment later.
const EDITOR_SETTLE_MS = 2_000;

// Selects a text field and types into it in one step (docs/browser-reliability.md), with the same
// selection, focus and events as Playwright's fill except beforeinput, which execCommand does not
// send. Rich editors build on that event and keep fill, followed by a look at what they hold.
// Returns the length the field kept when its maxlength cut the text.
async function fillField(field, value) {
  // What fill waits for; a read-only or disabled field runs into the same timeout.
  const deadline = Date.now() + FILL_TIMEOUT_MS;
  for (const state of ['visible', 'editable'])
    await field.waitForElementState(state, { timeout: Math.max(1, deadline - Date.now()) });
  const { outcome, shortenedTo } = await field.evaluate(typeInOneStep, value);
  if (outcome === 'typed') return shortenedTo;
  if (outcome === 'failed') throw new Error('browser_text_not_entered');
  if (outcome === 'unconfirmed') throw new Error('browser_text_unconfirmed');
  const before = outcome === 'editor'
    ? await field.evaluateHandle(element => ({ text: element.textContent, html: element.innerHTML })) : undefined;
  await field.fill(value, { timeout: FILL_TIMEOUT_MS });
  if (before && !await field.evaluate(editorHolds, { value, before, patience: EDITOR_SETTLE_MS }).catch(() => false))
    throw new Error('browser_text_unconfirmed');
}

// Runs in the page.
function typeInOneStep(element, value) {
  if (!element.isConnected) return { outcome: 'failed' };
  if (element.isContentEditable) return { outcome: 'editor' };
  const input = element.nodeName.toLowerCase() === 'input';
  if (!input && element.nodeName.toLowerCase() !== 'textarea') return { outcome: 'other' };
  if (input && !['text', 'email', 'number', 'password', 'search', 'tel', 'url'].includes(element.type)) return { outcome: 'other' };
  if (input && element.type === 'number') {
    value = value.trim();
    // fill has the error for this.
    if (isNaN(Number(value))) return { outcome: 'other' };
  }
  // Nothing to insert: fill presses Delete.
  if (!value) return { outcome: 'other' };
  const before = element.value;
  if (input) element.select();
  else element.setSelectionRange(0, before.length);
  element.focus();
  // A page can pass the focus on at once, also to another field of the same document.
  if (element.getRootNode().activeElement !== element) return { outcome: 'failed' };
  if (!document.execCommand('insertText', false, value)) return { outcome: 'failed' };
  const after = element.value;
  if (!after || (after === before && after !== value)) return { outcome: 'unconfirmed' };
  const shortened = element.maxLength >= 0 && value.length > element.maxLength && after.length <= element.maxLength;
  return { outcome: 'typed', shortenedTo: shortened ? after.length : undefined };
}

// Runs in the page. An editor may change case, quotes, line breaks and Markdown, so letters and digits
// are compared, or all visible characters when the text has none. Anything else counts as unconfirmed.
async function editorHolds(element, { value, before, patience }) {
  const visible = text => text.normalize('NFKC').toLowerCase().replace(/[\s\p{Cf}\p{Variation_Selector}]/gu, '');
  const words = text => visible(text).replace(/[^\p{L}\p{N}]/gu, '');
  const reduce = words(value) ? words : visible;
  const wanted = reduce(value);
  const holds = () => {
    if (!element.isConnected) return false;
    const now = reduce(element.textContent);
    if (now === wanted && reduce(before.text) === wanted && wanted) return true;
    // Blank text shows in the markup only.
    const changed = wanted ? element.textContent !== before.text : element.innerHTML !== before.html || now === '';
    return changed && (wanted ? now.includes(wanted) : now === '');
  };
  for (const deadline = Date.now() + patience; !holds();) {
    if (Date.now() > deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return true;
}

export class BrowserSession {
  constructor(backend, engine, connect = connectBrowser, probeTimeoutMs = PROBE_TIMEOUT_MS) {
    this.backend = backend;
    this.readPage = backend.readPage ?? ((page, collect) => collect(text => text));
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
  start(connection) {
    this.connecting ??= this.#start(connection).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async #start(connection) {
    connection ??= await this.backend.start();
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
    return this.readPage(page, async mask => ({ url: mask(page.url(), true), title: mask(await page.title()) }));
  }

  async snapshot() {
    const page = await this.#activePage();
    return this.readPage(page, mask => accessibilitySnapshot(page, this.refs, mask));
  }

  async downloadClick(ref, transferId) {
    const locator = this.refs.resolve(ref);
    const page = await this.#activePage();
    return this.backend.downloads.start(page, transferId, () => locator.click({ timeout: 10_000, noWaitAfter: true }));
  }

  async click(ref) {
    const locator = this.refs.resolve(ref);
    const page = await this.#activePage();
    await locator.click({ timeout: 10_000 });
    return this.readPage(page, mask => ({ clicked: ref, url: mask(page.url(), true) }));
  }

  async type(ref, value, submit = false) {
    const locator = this.refs.resolve(ref);
    await this.#activePage();
    const shortenedTo = await fillField(locator, value);
    if (submit) await locator.press('Enter');
    return { typed: ref, submitted: submit, ...(shortenedTo !== undefined && {
      shortenedTo, note: `The field takes only ${shortenedTo} characters, so the text was cut.`
    }) };
  }

  // The hub types it (docs/design/browser-secrets.md): this side names the field and never has the value.
  async focusField(ref) {
    const field = this.refs.resolve(ref);
    await this.#activePage();
    const deadline = Date.now() + FILL_TIMEOUT_MS;
    for (const state of ['visible', 'editable'])
      await field.waitForElementState(state, { timeout: Math.max(1, deadline - Date.now()) });
    if (!await field.evaluate(element => { element.focus(); return element.getRootNode().activeElement === element; }))
      throw new Error('browser_field_unclear');
    // Before it is typed: also an unclear outcome can have left the value in the field.
    await field.evaluate((element, mark) => element.setAttribute(mark, ''), SECRET_MARK);
    return { focused: true };
  }

  async submitField(ref) {
    await this.refs.resolve(ref).press('Enter');
    return { submitted: true };
  }

  async screenshot(format = 'png', fullPage = false, part) {
    const page = await this.#activePage();
    const cut = fullPage && part ? await this.#partOf(page, part) : {};
    if (part > cut.parts) return { part, parts: cut.parts };
    const { clip } = cut;
    const take = (type = format) => page.screenshot({
      type, fullPage, clip, timeout: PICTURE_MS,
      // Many sites have a button that shows the password.
      mask: page.frames().map(frame => frame.locator(`[${SECRET_MARK}]`)), maskColor: '#808080'
    });
    // The browser's own process knows what was typed by name, and covers it where the page shows it as text.
    let data;
    try { data = await (this.backend.takePicture?.(page, take, fullPage, clip) ?? take()); }
    catch (error) {
      // The page can have become shorter since it was measured, and the part is behind its end now.
      const now = clip && error.name !== 'TimeoutError' && await this.#partOf(page, part).catch(() => undefined);
      if (now && part > now.parts) return { part, parts: now.parts };
      throw error;
    }
    return { data: data.toString('base64'), mimeType: `image/${data[0] === 0xff ? 'jpeg' : 'png'}`, ...(clip && { part, parts: cut.parts }) };
  }

  // Where a part of the page is, and how many there are now. Without `clip` the page is not longer than one part.
  async #partOf(page, part) {
    const session = await page.context().newCDPSession(page);
    let timer;
    try {
      // A busy page does not answer, and the protocol has no timeout of its own.
      const { layoutViewport, cssLayoutViewport, cssContentSize } = await Promise.race([
        session.send('Page.getLayoutMetrics'),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('The page does not answer'), { name: 'TimeoutError' })), PICTURE_MS);
        })
      ]);
      // Both are whole numbers, so the scale is not exact, and a scrollbar would change where the parts begin.
      const ratio = Math.round(layoutViewport.clientWidth / cssLayoutViewport.clientWidth * 100) / 100;
      // Steps of four, so that a part begins at a whole pixel at the usual scales.
      const inPage = pixels => Math.floor(pixels / ratio / 4) * 4;
      const [height, step] = [inPage(PART_HEIGHT), inPage(PART_HEIGHT - PART_OVERLAP)];
      const parts = 1 + Math.max(0, Math.ceil((cssContentSize.height - height) / step));
      // Playwright cuts the width to the page's.
      return parts === 1 ? { parts } : { parts, clip: { x: 0, y: (part - 1) * step, width: 1_000_000, height } };
    } finally {
      clearTimeout(timer);
      // Not awaited: that, too, waits for a busy page.
      void session.detach().catch(() => undefined);
    }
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
    return Promise.all(pages.map((page, tabIndex) => this.readPage(page, async mask => ({
      index: tabIndex, active: page === this.page, title: mask(await page.title()), url: mask(page.url(), true)
    }))));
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
