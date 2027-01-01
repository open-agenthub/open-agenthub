import { BrowserDownloads } from './downloads.mjs';
import { BrowserPort, BrowserProcess } from './browser-process.mjs';
import { PageText } from './page-text.mjs';
import { PageTools } from './page-tools.mjs';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import http from 'node:http';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const execFile = promisify(execFileCallback);

export function viewerToken(lease) {
  const key = createHash('sha256').update(lease).digest();
  return createHmac('sha256', key).update('browser-viewer-v1').digest('hex');
}

export const COOKIE_STATE_VERSION = 1;
export const MIN_VIEWPORT = { width: 480, height: 320 };
export const MAX_VIEWPORT = { width: 2560, height: 1600 };
const DEFAULT_MAX_BYTES = 1_048_576;
const REQUEST_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT_MS = 45_000;
const CDP_READY_TIMEOUT_MS = 60_000;
// The hub waits 90 seconds by default for the whole start, and scheduling, the image and the X
// server come out of that too. Chromium and the restore therefore share one budget: with a limit
// each, a slow Chromium and a slow storage together would pass the 90 seconds, and a browser
// without its cookies is worth more than one that never becomes ready.
const START_BUDGET_MS = 70_000;
const RESTORE_BUDGET_MS = 20_000;
// How long a cookie call that was already sent may outlast the restore. It cannot be recalled.
const ADD_COOKIES_SETTLE_MS = 5_000;
const RESTORE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
// The hub gives a paste or copy five seconds, then it tells the user that the action failed. It must
// not happen after that.
const CLIPBOARD_BUDGET_MS = 4_000;
const FOCUS_READ_TIMEOUT_MS = 1_500;
const FRAME_READ_TIMEOUT_MS = 1_000;
const TARGET_ID_TIMEOUT_MS = 500;
const VIEWPORT_WINDOW_RETRY_ATTEMPTS = 40;
const VIEWPORT_WINDOW_RETRY_DELAY_MS = 100;
const ALLOWED_SAME_SITE = new Set(['Strict', 'Lax', 'None']);
// Bounds one paste or copy so a single request cannot push an unbounded string through the
// supervisor and Chromium's input pipeline; far above anything typed into a form.
export const MAX_CLIPBOARD_CHARS = 262_144;
const MAX_CLIPBOARD_REQUEST_BYTES = 2 * 1024 * 1024;
// A secret has at most 16 KiB; JSON can write each byte as six.
const MAX_SECRET_REQUEST_BYTES = 128 * 1024;
// An error whose message is written in this file and holds at most a number. Only these messages
// reach the log: those of Playwright and of a parser can quote the data they failed on.
class SupervisorError extends Error {}
class SizeLimitError extends SupervisorError {}
class BrowserStuckError extends SupervisorError {}
class ViewportRequestError extends Error {}
class ClipboardRequestError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
class ClipboardTargetError extends ClipboardRequestError {
  constructor(message) { super(message, 409); }
}

// Of one line: a line break would end the field or send the form.
export function validateSecret(value) {
  const { text, sites, anyField = false } = value ?? {};
  if (typeof text !== 'string' || [...text].length < 8 || /[\r\n\0]/.test(text) || typeof anyField !== 'boolean' ||
      !Array.isArray(sites) || !sites.every(site => typeof site === 'string')) throw new ClipboardRequestError('Secret request is invalid');
  return { text, sites, anyField };
}

export function validateClipboardText(value) {
  const text = value?.text;
  if (typeof text !== 'string') throw new ClipboardRequestError('Clipboard text is missing');
  if (text.length > MAX_CLIPBOARD_CHARS) throw new ClipboardRequestError('Clipboard text exceeds size limit', 413);
  return text;
}

// Runs in a frame's isolated world, which shares the document with the page's scripts but none of
// their objects (docs/browser-reliability.md). A password field answers empty, as it does for a
// native copy.
export function readFrameSelection() {
  const active = document.activeElement;
  let text;
  if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') &&
      typeof active.selectionStart === 'number') {
    text = active.type === 'password' ? ''
      : active.value.slice(active.selectionStart, active.selectionEnd ?? active.selectionStart);
  } else {
    text = document.getSelection()?.toString() ?? '';
  }
  return { focused: document.hasFocus(), text };
}

// Also in the isolated world: the element that typed text goes to, in open shadow roots as well.
export function readActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

// Also in the isolated world. Checks the site and the field and types in one step, so nothing can
// change in between, and only the document that was checked can get the text: execCommand acts on its
// own document, while Input.insertText follows the focus. The site is the origin of this very
// document, not of the page around it: a sign-in form in a frame belongs to the frame's site.
export function typeIntoField(text, sites, anyField) {
  const site = self.origin;
  if (!site.startsWith('https://')) return { refused: 'not_https', site };
  if (!sites.includes(site)) return { refused: 'site_not_allowed', site };
  let field = document.activeElement;
  while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
  const input = field instanceof HTMLInputElement;
  if (!input && !(field instanceof HTMLTextAreaElement)) return { refused: 'no_field', site };
  if (!(input && field.type === 'password')) {
    if (input && !['text', 'email', 'tel', 'url', 'search', 'number'].includes(field.type)) return { refused: 'no_field', site };
    if (!anyField) return { refused: 'not_a_password_field', site };
  }
  if (field.disabled || field.readOnly) return { refused: 'not_editable', site };
  if (field.maxLength >= 0 && field.maxLength < text.length) return { refused: 'too_long', site };
  // The field can be focused by a person as well as by the page tool.
  field.setAttribute('data-agenthub-secret', '');
  field.select();
  // Selecting runs no script of the page, and nothing else can between these lines. Checked nonetheless,
  // because the text cannot be taken back.
  if (field.getRootNode().activeElement !== field) return { refused: 'no_field', site };
  if (!document.execCommand('insertText', false, text)) return { refused: 'not_editable', site };
  // The page can have changed it while it was typed.
  return field.value === text ? { typed: true, site } : { refused: 'unconfirmed', site };
}

// The active element is a frame, or holds one in a closed shadow root, and which one is not known.
const UNKNOWN_FRAME = Symbol('unknown frame');

// The frames from the top document down to the one that typed text goes to, each the active element of
// the one before. Undefined when a frame on the way is missing because it could not be read. While the
// page has the focus, every document on the way must report it, and no other.
export function focusPath(top, frames) {
  const path = [top];
  for (let frame = top; frame.into;) {
    const focusedBelow = frames.filter(other => other.parentId === frame.id && other.focused);
    const next = frame.into !== UNKNOWN_FRAME ? frames.find(other => other.id === frame.into)
      : focusedBelow.length === 1 ? focusedBelow[0] : undefined;
    if (!next || path.includes(next)) return undefined;
    path.push(frame = next);
  }
  if (!top.focused) return path;
  return frames.every(frame => frame.focused === path.includes(frame)) ? path : undefined;
}

// Reads which frame of one page has the focus, over CDP sessions of its own. A frame in another
// process has its own session; the others are read through the session of the page or frame that
// contains them.
class PageFocus {
  constructor(context, page) {
    this.context = context;
    this.page = page;
    this.sessions = [];
  }

  // Nothing is kept between two reads: a frame or the page can have navigated meanwhile. The top frame
  // has to answer. Others may fail, as frames come and go and some are broken for good; focusPath
  // notices when one of those is on the way.
  async read() {
    const main = this.page.mainFrame();
    const inside = this.page.frames().filter(frame => frame !== main);
    const [own, ...others] = await Promise.all([this.readTarget(this.page), ...inside.map(frame =>
      within(this.readTarget(frame), FRAME_READ_TIMEOUT_MS).catch(() => []))]);
    const top = own.find(frame => !frame.parentId);
    if (!top) throw new SupervisorError('The top frame could not be read');
    return { focused: top.focused, path: focusPath(top, [...own, ...others.flat()]) };
  }

  async readTarget(target) {
    // Refused for a frame without a process of its own.
    const session = await this.context.newCDPSession(target);
    this.sessions.push(session);
    // Given up on meanwhile.
    if (this.closed) void session.detach().catch(() => undefined);
    return this.readSession(session);
  }

  // Playwright 1.66 turns on emulated focus for every tab it attaches to, noDefaults or not, and
  // every client that connects later (the agent's browser MCP) does it again (#627, #740). Emulated,
  // every tab reports focus. The setting belongs to the page, not to the client that set it: switched
  // off here, the page reports the browser's real focus until the next client attaches, hence right
  // before each read rather than once. Rejected: holding playwright-core at 1.65, because the agent
  // runtime has moved on and its connection alone re-enables the emulation.
  async readSession(session) {
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    const before = await this.framesOf(session);
    const states = await Promise.all(before.map(frame => within(this.readFrame(session, frame), FRAME_READ_TIMEOUT_MS).catch(() => undefined)));
    // Context ids start again in a new process, so after a navigation one could name a context of the
    // next document. The answer counts only if the frame had the same document before and after.
    const after = await this.framesOf(session);
    return states.filter(state => state && after.some(frame => frame.id === state.id && frame.document === state.document));
  }

  async framesOf(session) {
    const { frameTree } = await session.send('Page.getFrameTree');
    const frames = [];
    const collect = ({ frame, childFrames = [] }) => {
      // The loader changes when the frame loads another document, its id does not.
      frames.push({ id: frame.id, parentId: frame.parentId, document: frame.loaderId, session });
      childFrames.forEach(collect);
    };
    collect(frameTree);
    return frames;
  }

  async readFrame(session, frame) {
    const { executionContextId } = await session.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'agenthub-focus' });
    const call = async (read, returnByValue) => {
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        functionDeclaration: read.toString(), executionContextId, returnByValue,
      });
      if (exceptionDetails || !result) throw new SupervisorError('A frame could not be read');
      return result;
    };
    const { value } = await call(readFrameSelection, true);
    if (typeof value?.focused !== 'boolean' || typeof value.text !== 'string') throw new SupervisorError('A frame could not be read');
    const active = await call(readActiveElement, false);
    return { ...frame, ...value, into: active.objectId ? await this.frameIn(session, active.objectId) : undefined };
  }

  // The frame an element shows. The browser knows its id, also when it runs in another process.
  async frameIn(session, objectId) {
    const { node } = await session.send('DOM.describeNode', { objectId });
    if (node.frameId) return node.frameId;
    if (/^(IFRAME|FRAME|OBJECT|EMBED|FENCEDFRAME)$/i.test(node.nodeName)) return UNKNOWN_FRAME;
    // For a closed shadow root, the page's document names only the element around it.
    if (!node.shadowRoots?.some(root => root.shadowRootType === 'closed')) return undefined;
    const { node: whole } = await session.send('DOM.describeNode', { objectId, depth: -1, pierce: true });
    const showsFrame = part => Boolean(part.frameId) || [...part.children ?? [], ...part.shadowRoots ?? []].some(showsFrame);
    return whole.shadowRoots.some(showsFrame) ? UNKNOWN_FRAME : undefined;
  }

  close() {
    this.closed = true;
    for (const session of this.sessions) void session.detach().catch(() => undefined);
  }
}

// Runs in every frame before the page's own scripts. Chromium gives window.open a window of its
// own as soon as the features name a size, a position or "popup", and the viewer's VNC picture
// then shows that window drawn over the first, with no way to tell which one the agent drives
// (#236). Without those features the same call opens a tab, and window.opener still works, so a
// sign-in popup still posts its result back. noopener and noreferrer change what the call
// returns and stay.
export function openPopupsAsTabs() {
  const open = window.open;
  window.open = new Proxy(open, {
    apply(target, self, args) {
      if (args.length > 2 && args[2] != null) {
        args[2] = String(args[2]).split(/[\s,]+/)
          .filter(feature => /^(noopener|noreferrer)(=|$)/i.test(feature)).join(',');
      }
      return Reflect.apply(target, self, args);
    },
  });
}

export function decodeCookieState(input, maxBytes = DEFAULT_MAX_BYTES) {
  return readCookieState(input, maxBytes) ?? [];
}

// Null for state that cannot be read, which is not the same as a state without cookies.
function readCookieState(input, maxBytes) {
  try {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
    if (bytes.byteLength > maxBytes) return null;
    const state = JSON.parse(bytes.toString('utf8'));
    if (!state || state.version !== COOKIE_STATE_VERSION || !Array.isArray(state.cookies)) return null;
    const cookies = state.cookies.slice(0, 10_000).map(normalizeCookie).filter(Boolean);
    return cookies.length === 0 && state.cookies.length > 0 ? null : cookies;
  } catch { return null; }
}

export function encodeCookieState(cookies, maxBytes = DEFAULT_MAX_BYTES) {
  const safe = Array.isArray(cookies) ? cookies.slice(0, 10_000).map(normalizeCookie).filter(Boolean) : [];
  const body = JSON.stringify({ version: COOKIE_STATE_VERSION, cookies: safe });
  if (Buffer.byteLength(body) > maxBytes) throw new SupervisorError('Cookie state exceeds configured size limit');
  return body;
}

export function validateViewport(value) {
  const width = value?.width;
  const height = value?.height;
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < MIN_VIEWPORT.width || height < MIN_VIEWPORT.height ||
      width > MAX_VIEWPORT.width || height > MAX_VIEWPORT.height) {
    throw new ViewportRequestError('Viewport dimensions are invalid');
  }
  return { width, height };
}

function normalizeCookie(cookie) {
  if (!cookie || typeof cookie !== 'object') return null;
  if (!nonEmpty(cookie.name) || typeof cookie.value !== 'string' || !nonEmpty(cookie.domain) || !nonEmpty(cookie.path)) return null;
  if (!Number.isFinite(cookie.expires) || typeof cookie.httpOnly !== 'boolean' || typeof cookie.secure !== 'boolean') return null;
  if (!ALLOWED_SAME_SITE.has(cookie.sameSite)) return null;
  return { name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path,
    expires: cookie.expires, httpOnly: cookie.httpOnly, secure: cookie.secure, sameSite: cookie.sameSite };
}
function nonEmpty(value) { return typeof value === 'string' && value.length > 0 && value.length <= 4096; }

// Do not forward credentials, paths or query strings from a page to the viewer or MCP.
export function dialogOrigin(url) {
  try {
    const origin = new URL(url).origin;
    return /^https?:\/\//.test(origin) ? origin : null;
  } catch { return null; }
}

export class BrowserSupervisor {
  dialogs = new Map();
  dialogOrigins = new WeakMap();
  targetIds = new WeakMap();
  // Whether the stored cookies are in the browser, or known not to exist. Without that a checkpoint
  // would replace them with whatever the jar holds, an empty one after a failed restore.
  mayCheckpoint = false;

  constructor(options = {}) {
    this.callbackUrl = options.callbackUrl ?? process.env.AGENTHUB_BROWSER_CALLBACK_URL ?? '';
    this.leaseId = options.leaseId ?? process.env.AGENTHUB_BROWSER_LEASE_ID ?? '';
    this.token = options.token ?? process.env.AGENTHUB_BROWSER_LEASE_TOKEN ?? '';
    this.maxBytes = positiveInt(options.maxBytes ?? process.env.AGENTHUB_BROWSER_COOKIE_MAX_BYTES, DEFAULT_MAX_BYTES);
    this.checkpointSeconds = positiveInt(options.checkpointSeconds ?? process.env.AGENTHUB_BROWSER_COOKIE_CHECKPOINT_SECONDS, 60);
    this.cdpUrl = options.cdpUrl ?? 'http://127.0.0.1:9223';
    this.fetch = options.fetch ?? globalThis.fetch;
    // noDefaults keeps the viewer's browser settings; focus emulation, which it no longer
    // prevents since playwright-core 1.66, is undone in PageFocus.
    this.connect = options.connect ?? ((url, timeout) => chromium.connectOverCDP(url, { noDefaults: true, timeout }));
    this.setInterval = options.setInterval ?? globalThis.setInterval;
    this.clearInterval = options.clearInterval ?? globalThis.clearInterval;
    this.execFile = options.execFile ?? execFile;
    this.startBudgetMs = options.startBudgetMs ?? START_BUDGET_MS;
    this.restoreBudgetMs = options.restoreBudgetMs ?? RESTORE_BUDGET_MS;
    this.addCookiesSettleMs = options.addCookiesSettleMs ?? ADD_COOKIES_SETTLE_MS;
    this.clipboardBudgetMs = options.clipboardBudgetMs ?? CLIPBOARD_BUDGET_MS;
    this.pageText = new PageText();
    this.downloads = new BrowserDownloads(this, options.downloadDirectory);
    this.pageTools = new PageTools(this.cdpUrl, this.pageText.read, this.downloads);
    this.preparationUrl = options.preparationUrl ?? (process.env.AGENTHUB_BROWSER_PREPARATION_URL ||
      (this.callbackUrl ? this.callbackUrl + '/values' : ''));
    this.process = options.launcher;
    this.port = options.compatibility;
    this.textReady = !this.preparationUrl && !this.token;
    this.restricted = false;
    this.healthPort = options.healthPort ?? 6081;
    this.sleep = options.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
    this.resizeTail = Promise.resolve();
    this.windowTail = Promise.resolve();
    this.context = options.context;
    this.browser = options.browser;
    this.timer = null;
    this.healthServer = null;
    this.shuttingDown = false;
    this.checkpointTail = Promise.resolve();
  }

  resizeViewport(width, height) {
    const viewport = validateViewport({ width, height });
    const operation = this.resizeTail.then(() => this.resizeViewportOnce(viewport));
    this.resizeTail = operation.catch(() => undefined);
    return operation;
  }

  async resizeViewportOnce({ width, height }) {
    try {
      await this.execFile('xrandr', ['--display', ':99', '--fb', `${width}x${height}`]);
    } catch (error) {
      let stdout = '';
      try {
        ({ stdout = '' } = await this.execFile('xrandr', ['--display', ':99', '--current']));
      } catch {
        throw error;
      }
      const current = /\bcurrent\s+(\d+)\s+x\s+(\d+)\b/.exec(stdout);
      if (!current || Number(current[1]) !== width || Number(current[2]) !== height)
        throw error;
    }
    const page = this.context?.pages?.()[0];
    if (!page) throw new SupervisorError('Chromium did not expose a page for viewport resize');
    for (let attempt = 0; ; attempt += 1) {
      let session;
      try {
        session = await this.context.newCDPSession(page);
        const { windowId } = await session.send('Browser.getWindowForTarget');
        await session.send('Browser.setWindowBounds', {
          windowId,
          bounds: { left: 0, top: 0, width, height, windowState: 'normal' },
        });
        return;
      } catch (error) {
        if (attempt >= VIEWPORT_WINDOW_RETRY_ATTEMPTS - 1) throw error;
      } finally {
        await session?.detach().catch(() => undefined);
      }
      await this.sleep(VIEWPORT_WINDOW_RETRY_DELAY_MS);
    }
  }

  // What still opens a window after openPopupsAsTabs — a CDP client asking for newWindow, or a
  // page that reached a window.open the script never saw — is reopened as a tab of the first
  // window and its own window closed. The tab loads the URL a second time, as a GET, so a form
  // POST's result and the opener are lost; leaving the window would put it over the first, and
  // every later tab, the agent's included, would open in whichever of the two had focus.
  keepInFirstWindow(page) {
    const operation = this.windowTail.then(() => this.moveToFirstWindow(page));
    this.windowTail = operation.catch(error => diagnostic('second window not folded', error));
    return operation;
  }

  async moveToFirstWindow(page) {
    const first = this.context.pages().find(candidate => !candidate.isClosed());
    if (!first || first === page || page.isClosed()) return false;
    const [home, own] = await Promise.all([this.windowOf(first), this.windowOf(page)]);
    if (home === own) return false;
    // A target created with a url reports about:blank until its navigation commits.
    await page.waitForURL(url => url.href !== 'about:blank', { waitUntil: 'commit', timeout: 5_000 })
      .catch(() => undefined);
    const url = page.url();
    await page.close();
    // With its own window gone, the first window is the last active one, where Chromium puts a
    // new target.
    const tab = await this.context.newPage();
    if (url !== 'about:blank') await tab.goto(url, { waitUntil: 'commit' });
    return true;
  }

  async windowOf(page) {
    const session = await this.context.newCDPSession(page);
    try {
      return (await session.send('Browser.getWindowForTarget')).windowId;
    } finally {
      await session.detach().catch(() => undefined);
    }
  }

  // Runs action(session, text) for the frame the user is in, on that frame's own session. The browser
  // decides where that is, never the page (docs/browser-reliability.md). When it is not clear, nothing
  // happens, and the user is told that the action failed.
  async withFocusedFrame(action) {
    const deadline = Date.now() + this.clipboardBudgetMs;
    const opened = new Map();
    try {
      const found = await this.locateFocus(opened);
      // The focus can have moved meanwhile, so everything is read again right before the action.
      const now = await this.locateFocus(opened);
      if (now.key !== found.key) throw new ClipboardTargetError('The focus moved');
      if (Date.now() > deadline) throw new ClipboardTargetError('Chromium took too long');
      return await action(now.frame.session, now.frame.text, now.frame);
    } finally {
      // Not awaited: a stuck page may never answer.
      for (const focus of opened.values()) focus.close();
    }
  }

  async locateFocus(opened) {
    const fronts = await this.frontPages();
    const states = await Promise.all(fronts.filter(Boolean).map(async page => {
      let focus = opened.get(page);
      if (!focus) opened.set(page, focus = new PageFocus(this.context, page));
      // A page that is stuck, for example behind a dialog, does not answer.
      try { return await within(focus.read(), FOCUS_READ_TIMEOUT_MS); }
      catch { throw new ClipboardTargetError('The page in front does not answer'); }
    }));
    const focused = states.filter(state => state.focused);
    // No page has the focus: it is in the address bar, or the window has none. With one window, the tab
    // in front is still the one the user is looking at, and text goes to its active element.
    const target = focused.length === 0 && fronts.length === 1 ? states[0] : focused.length === 1 ? focused[0] : undefined;
    if (!target?.path) throw new ClipboardTargetError('No single page has the focus');
    return {
      frame: target.path.at(-1),
      // Every document on the way counts: a frame keeps its id when it loads another one.
      key: JSON.stringify([target.focused, ...target.path.map(frame => [frame.id, frame.document])]),
    };
  }

  // The front tab of every window, undefined for one that is no page of this context. No other tab is
  // considered, even if it reports focus. Visibility does not tell them apart either: a Playwright 1.66
  // client keeps every tab 'visible' for as long as it is attached. Chromium lists its targets most
  // recently active first, whatever the emulation says; which window is in use is not part of that.
  async frontPages() {
    try {
      const response = await this.fetch(`${this.cdpUrl}/json/list`, { signal: AbortSignal.timeout(FOCUS_READ_TIMEOUT_MS) });
      if (!response.ok) throw new SupervisorError(`target list returned ${response.status}`);
      const targets = (await response.json()).filter(target => target.type === 'page').map(target => target.id);
      const windows = await this.windowsOf(targets);
      const pages = this.context.pages();
      const ids = await Promise.all(pages.map(page => within(this.targetIdOf(page), TARGET_ID_TIMEOUT_MS).catch(() => undefined)));
      const fronts = new Map();
      targets.forEach((target, index) => {
        if (windows[index] !== undefined && !fronts.has(windows[index])) fronts.set(windows[index], pages[ids.indexOf(target)]);
      });
      return [...fronts.values()];
    } catch { throw new ClipboardTargetError('The tab in front is not known'); }
  }

  async windowsOf(targets) {
    const session = await this.browser.newBrowserCDPSession();
    try {
      // A target in no window is not on the screen. Any other failure must not be skipped: the next tab
      // in the list would then pass for the one in front.
      return await within(Promise.all(targets.map(targetId => session.send('Browser.getWindowForTarget', { targetId })
        .then(({ windowId }) => windowId, error => {
          if (/Browser window not found/.test(error?.message)) return undefined;
          throw error;
        }))), FOCUS_READ_TIMEOUT_MS);
    } finally {
      void session.detach().catch(() => undefined);
    }
  }

  // Kept, because a page that is stuck does not even open a session. It never changes for a page.
  targetIdOf(page) {
    let id = this.targetIds.get(page);
    if (!id) {
      id = this.readTargetId(page);
      this.targetIds.set(page, id);
      id.catch(() => this.targetIds.delete(page));
    }
    return id;
  }

  async readTargetId(page) {
    const session = await this.context.newCDPSession(page);
    try {
      return (await session.send('Target.getTargetInfo')).targetInfo.targetId;
    } finally {
      await session.detach().catch(() => undefined);
    }
  }

  async paste(text) {
    if (!text) return;
    await this.withFocusedFrame(session => session.send('Input.insertText', { text }));
  }

  // Reads the selection first, then lets Chromium run its own copy or cut command, so the page
  // still sees the shortcut it expects and a cut removes the text it handed over. Reading after
  // the cut would find the selection already gone.
  async copy(cut) {
    return this.withFocusedFrame(async (session, text) => {
      if (text.length > MAX_CLIPBOARD_CHARS) throw new ClipboardRequestError('Selection exceeds size limit', 413);
      if (!text) return '';
      const key = cut ? 'x' : 'c';
      const event = {
        key, code: `Key${key.toUpperCase()}`, modifiers: 2,
        windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0),
      };
      await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event, commands: [cut ? 'cut' : 'copy'] });
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
      return text;
    });
  }

  // Types a stored secret into the field in use, on the sites its owner allows
  // (docs/session-secrets.md). The hub sends both, and neither it nor the agent can tell which site
  // the field is on; only this place can. The answer never holds the value.
  async typeSecret({ text, sites, anyField }) {
    return this.withFocusedFrame(async (session, _, frame) => {
      const { executionContextId } = await session.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'agenthub-focus' });
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        functionDeclaration: typeIntoField.toString(), executionContextId, returnByValue: true,
        arguments: [text, sites, anyField].map(value => ({ value })),
      });
      if (exceptionDetails || !result?.value) throw new SupervisorError('The field could not be read');
      return result.value;
    });
  }

  // Errors are reported by status only: a parser's message can quote the value.
  async handleSecretRequest(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const body = await readJsonRequestBounded(request, MAX_SECRET_REQUEST_BYTES, ClipboardRequestError);
      // Required, unlike for a dialog: by the time a value arrives, another browser can have the address.
      if (!this.leaseId || request.headers['x-browser-lease'] !== this.leaseId) throw new ClipboardTargetError('Another browser is meant');
      if (!await this.prepareText()) return response.writeHead(503).end();
      const secret = validateSecret(body);
      if (this.exposed || this.restarting || (this.process && !this.restricted)) return response.writeHead(409).end();
      // A lost response can leave the value in the document.
      this.pageText.remember(secret.text, body.name, secret.sites);
      const answer = await this.typeSecret(secret);
      if (answer.site) answer.site = this.pageText.forOrigin(answer.site)(answer.site, true);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(answer));
    } catch (error) {
      if (error instanceof ClipboardTargetError) diagnostic('secret not typed');
      response.writeHead(error instanceof ClipboardRequestError ? error.status : error instanceof SyntaxError ? 400 : 500);
      response.end();
    }
  }

  // Clipboard text is the user's own data: a failure is reported by status only and the text
  // never reaches a log line.
  async handleClipboardRequest(request, response) {
    try {
      const body = await readJsonRequestBounded(request, MAX_CLIPBOARD_REQUEST_BYTES, ClipboardRequestError);
      if (request.url === '/clipboard/paste') {
        await this.paste(validateClipboardText(body));
        response.writeHead(204, { 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      const text = await this.copy(body?.cut === true);
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ text }));
    } catch (error) {
      const invalid = error instanceof SyntaxError || error instanceof ClipboardRequestError;
      if (!invalid) diagnostic('clipboard request failed', error);
      if (error instanceof ClipboardTargetError) diagnostic(`clipboard request refused: ${error.message}`);
      response.writeHead(error instanceof ClipboardRequestError ? error.status : invalid ? 400 : 500);
      response.end();
    }
  }

  async watchDialogPage(page) {
    const clear = () => {
      this.dialogOrigins.delete(page);
      for (const dialog of this.dialogs.keys())
        if (dialog.page() === page) this.dialogs.delete(dialog);
    };
    page.on('close', clear);
    page.on('crash', clear);
    // Dialog.page() is the top-level page. Only the CDP event identifies the
    // initiating frame. A tab can close before the extra session attaches.
    try {
      const session = await this.context.newCDPSession(page);
      const origins = new Map();
      session.on('Page.frameNavigated', ({ frame }) => origins.set(frame.id, frame.securityOrigin));
      session.on('Page.frameDetached', ({ frameId }) => origins.delete(frameId));
      session.on('Page.javascriptDialogOpening', event => {
        this.dialogOrigins.set(page, { site: dialogOrigin(event.url), origin: origins.get(event.frameId) });
      });
      session.on('Page.javascriptDialogClosed', () => this.dialogOrigins.delete(page));
      await session.send('Page.enable');
      function remember({ frame, childFrames }) {
        if (!origins.has(frame.id)) origins.set(frame.id, frame.securityOrigin);
        childFrames?.forEach(remember);
      }
      remember((await session.send('Page.getFrameTree')).frameTree);
    } catch { this.dialogOrigins.delete(page); }
  }

  async handleDialog(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'application/json');
    // Meant for the browser that had this address before.
    const lease = request.headers['x-browser-lease'];
    if (lease && lease !== this.leaseId) {
      response.statusCode = 409;
      response.end();
      return;
    }
    try {
      const body = await readJsonRequestBounded(request, 65536);
      const [dialog, id] = this.dialogs.entries().next().value ?? [];
      if (body?.accept == null && body?.id == null) {
        // The dialog and its frame information arrive on separate connections.
        if (dialog && this.pageText.active) {
          for (let n = 0; n < 20 && !this.dialogOrigins.has(dialog.page()); n++) await this.sleep(5);
          if (!this.dialogs.has(dialog)) return response.end(JSON.stringify({ pending: null }));
        }
        const source = dialog && this.dialogOrigins.get(dialog.page());
        const mask = this.pageText.forDialog(source?.origin);
        const pending = dialog ? {
          id, origin: mask(source?.site, true) ?? null,
          type: dialog.type(), message: mask(dialog.message(), false, 4096).slice(0, 4096),
          defaultPrompt: mask(dialog.defaultValue(), false, 4096).slice(0, 4096)
        } : null;
        response.end(JSON.stringify({ pending }));
        return;
      }
      if (!dialog || body.id !== id) response.statusCode = 409;
      else if (typeof body.accept !== 'boolean' || (body.promptText != null &&
        (typeof body.promptText !== 'string' || body.promptText.length > 4096))) response.statusCode = 400;
      else {
        // Claim before awaiting CDP so a stale click cannot answer a later prompt.
        this.dialogs.delete(dialog);
        if (body.accept) await dialog.accept(body.promptText ?? dialog.defaultValue());
        else await dialog.dismiss();
        response.statusCode = 204;
      }
    } catch (error) {
      response.statusCode = error instanceof SyntaxError || error instanceof ViewportRequestError ? 400 : 502;
    }
    response.end();
  }

  async handleRequest(request, response) {
    const health = request.method === 'GET' && request.url === '/healthz';
    const supplied = Buffer.from(request.headers['x-browser-viewer'] ?? '');
    if ('origin' in request.headers || (!health && (!this.token || supplied.length !== 64 ||
        !timingSafeEqual(supplied, Buffer.from(viewerToken(this.token)))))) {
      response.writeHead(403);
      response.end();
      return;
    }
    if (request.method === 'POST' && request.url === '/secret/prepare-v3') {
      if (!this.leaseId || request.headers['x-browser-lease'] !== this.leaseId) return response.writeHead(409).end();
      try {
        if (!await this.prepareText()) return response.writeHead(503).end();
        if (this.exposed || this.restarting) {
          this.restarting ??= this.restartPrivate();
          await this.restarting;
          return response.writeHead(202).end();
        }
        await this.process?.restrict();
        this.restricted = true;
        return response.writeHead(204).end();
      } catch { return response.writeHead(503).end(); }
    }
    if (this.restarting && request.url !== '/healthz') return response.writeHead(503).end();
    if (request.method === 'POST' && ['/upload/field', '/upload/file'].includes(request.url)) {
      if (!this.leaseId || request.headers['x-browser-lease'] !== this.leaseId) return response.writeHead(409).end();
      const reply = value => {
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify(value));
      };
      try {
        const meta = JSON.parse(Buffer.from(request.headers['x-browser-upload'], 'base64').toString());
        if (request.url === '/upload/field') {
          if (!await this.prepareText()) return reply({ error: 'browser_text_unavailable' });
          return reply(await this.pageTools.prepareUpload(meta));
        }
        const files = await readUpload(request, meta.files);
        const field = await this.pageTools.takeUpload(meta, files.length);
        // The page can start sending the file before its change handler returns.
        // Never retry on a navigation or a lost response.
        try {
          await field.setInputFiles(files, { timeout: 15000 });
          return reply({ uploaded: true });
        } catch { return reply({ error: 'browser_upload_unconfirmed' }); }
      } catch (error) {
        const known = ['browser_upload_changed', 'browser_upload_field', 'stale_browser_reference', 'browser_upload_https', 'browser_connection_lost'];
        return reply({ error: known.includes(error.message) ? error.message : 'browser_upload_failed' });
      }
    }
    if (request.method === 'POST' && request.url === '/page' &&
        request.headers['content-type']?.split(';')[0] === 'application/json') {
      if (!this.leaseId || request.headers['x-browser-lease'] !== this.leaseId) {
        response.writeHead(409).end();
        return;
      }
      try {
        const body = await readJsonRequestBounded(request, 256 * 1024);
        let result;
        if (body?.action !== 'open' && !await this.prepareText()) result = { error: 'browser_text_unavailable' };
        else if (['armDownload', 'cancelDownload'].includes(body?.action)) result = await this.downloads.viewer(body);
        else result = await this.pageTools.handle(body);
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify(result));
      } catch { response.writeHead(400).end(); }
      return;
    }
    if (request.method === 'POST' && request.url === '/dialog' &&
        request.headers['content-type']?.split(';')[0] === 'application/json') {
      if (!await this.prepareText()) return response.writeHead(503).end();
      await this.handleDialog(request, response);
      return;
    }
    if (health) {
      response.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      response.end('ok');
      return;
    }
    if (request.method === 'POST' && request.url === '/secret/type-v3') {
      await this.handleSecretRequest(request, response);
      return;
    }
    if (request.method === 'POST' && (request.url === '/clipboard/paste' || request.url === '/clipboard/copy')) {
      await this.handleClipboardRequest(request, response);
      return;
    }
    if (request.method !== 'PUT' || request.url !== '/viewport') {
      response.writeHead(404);
      response.end();
      return;
    }
    try {
      const viewport = validateViewport(await readJsonRequestBounded(request, 1024));
      await this.resizeViewport(viewport.width, viewport.height);
      response.writeHead(204);
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof ViewportRequestError))
        diagnostic('viewport resize failed', error);
      response.writeHead(error instanceof SyntaxError || error instanceof ViewportRequestError ? 400 : 500);
    }
    response.end();
  }

  async attach(deadline) {
    await waitForCdp(this.cdpUrl, this.fetch, Math.min(CDP_READY_TIMEOUT_MS, this.startBudgetMs));
    // Playwright reads a timeout of 0 as none.
    this.browser = await this.connect(this.cdpUrl, Math.max(1, deadline - Date.now()));
    this.context = this.browser.contexts()[0];
    if (!this.context) throw new SupervisorError('Chromium did not expose a default context');
    // Playwright maps Page.javascriptDialogOpening to dialog and answers through
    // Page.handleJavaScriptDialog. Without a listener it answers immediately.
    this.context.on('dialog', dialog => this.dialogs.set(dialog, crypto.randomUUID()));
    this.context.on('dialogclosed', dialog => this.dialogs.delete(dialog));
    this.context.on('page', page => void this.watchDialogPage(page));
    this.context.on('page', page => void this.targetIdOf(page).catch(() => undefined));
    for (const page of this.context.pages()) void this.targetIdOf(page).catch(() => undefined);
    await Promise.all(this.context.pages().map(page => this.watchDialogPage(page)));
    if (this.browser.newBrowserCDPSession) await this.downloads.watch(this.browser);
    await this.context.addInitScript(openPopupsAsTabs);
    this.context.on('page', page => void this.keepInFirstWindow(page).catch(() => undefined));
  }

  async restartPrivate() {
    await this.port.close();
    await this.process.restrict();
    await this.downloads.stop();
    this.pageTools.close();
    this.dialogs.clear();
    const checkpoint = this.mayCheckpoint;
    this.mayCheckpoint = false;
    await this.checkpointTail;
    const cookies = await this.context.cookies();
    await this.process.stop();
    await this.process.start();
    await this.attach(Date.now() + this.startBudgetMs);
    await this.context.addCookies(cookies);
    this.mayCheckpoint = checkpoint;
    this.exposed = false;
    this.restricted = true;
    // Clear only on success. A rejected restart keeps this browser unavailable
    // because we cannot tell which parts of the transition completed.
    this.restarting = null;
  }

  async start() {
    const deadline = Date.now() + this.startBudgetMs;
    this.restricted = await this.process?.restricted() ?? false;
    await this.process?.start();
    await this.attach(deadline);
    await this.prepareText(Math.max(1, Math.min(3000, deadline - Date.now())));
    await this.restore(Math.min(this.restoreBudgetMs, deadline - Date.now()));
    if (this.textReady && !this.restricted && this.port) {
      await this.port.open();
      this.exposed = true;
    }
    this.timer = this.setInterval(() => void this.checkpoint(), this.checkpointSeconds * 1000);
    this.timer.unref?.();
    this.healthServer = http.createServer((request, response) => {
      void this.handleRequest(request, response);
    });
    await new Promise((resolve, reject) => {
      this.healthServer.once('error', reject);
      this.healthServer.listen(this.healthPort, '0.0.0.0', resolve);
    });
  }

  async prepareText(timeout = 3000) {
    if (this.textReady) return true;
    const signal = AbortSignal.timeout(timeout);
    this.preparing ??= untilAborted(this.loadText(signal), signal).catch(() => false).finally(() => { this.preparing = null; });
    return this.preparing;
  }

  async loadText(signal) {
    if (!this.token || !this.preparationUrl) return false;
    try {
      const response = await this.fetch(this.preparationUrl, {
        headers: { 'X-Browser-Token': this.token }, redirect: 'error', signal
      });
      if (!response.ok) return false;
      const { restricted, entries } = await readJsonBounded(response, 8 * 1024 * 1024);
      if (typeof restricted !== 'boolean') return false;
      if (signal.aborted) return false;
      if (!Array.isArray(entries) || !entries.every(item => typeof item?.text === 'string' &&
          item.text && typeof item.name === 'string' && Array.isArray(item.sites) && item.sites.every(site => typeof site === 'string'))) return false;
      for (const { text, name, sites } of entries) this.pageText.remember(text, name, sites);
      this.restricted ||= restricted || entries.length > 0;
      if (this.restricted) await this.process?.restrict();
      this.textReady = true;
      return true;
    } catch { return false; }
  }

  async stateUrls(signal) {
    if (!this.callbackUrl || !this.token) return null;
    try {
      const response = await fetchWithTimeout(this.fetch, this.callbackUrl, { headers: { 'X-Browser-Token': this.token }, signal });
      if (!response.ok) return null;
      const payload = await readJsonBounded(response, 16_384);
      return payload && typeof payload.getUrl === 'string' && typeof payload.putUrl === 'string' ? payload : null;
    } catch (error) { diagnostic('state URL request failed', error); return null; }
  }

  // True when stored cookies are in the browser. Rejects only when a cookie call never returned:
  // the start then fails, because the cookies could still arrive in a browser already in use.
  async restore(budgetMs = this.restoreBudgetMs) {
    if (!this.context) return false;
    const abort = new AbortController();
    const deadline = Date.now() + budgetMs;
    const timer = setTimeout(() => abort.abort(), Math.max(0, budgetMs));
    if (budgetMs <= 0) abort.abort();
    try {
      const cookies = await this.readStoredCookies(abort.signal, deadline);
      // Without object storage nothing says what a later one would hold.
      if (!cookies) return false;
      if (cookies.length > 0) await this.addStoredCookies(cookies, abort.signal);
      throwIfTimedOut(abort.signal);
      this.mayCheckpoint = true;
      return cookies.length > 0;
    } catch (error) {
      if (error instanceof BrowserStuckError) throw error;
      diagnostic('cookie restore failed; the stored cookies are kept and this browser saves none', error);
      return false;
    } finally {
      clearTimeout(timer);
      // Ends a response body that is still arriving.
      abort.abort();
    }
  }

  // The attempts are counted as well as timed, so a clock or a sleep that does not advance cannot
  // turn this into a loop without a pause.
  async readStoredCookies(signal, deadline) {
    for (let attempt = 0; ; attempt += 1) {
      throwIfTimedOut(signal);
      try {
        return await untilAborted(this.readStoredCookiesOnce(signal), signal);
      } catch (error) {
        const delay = RESTORE_RETRY_DELAYS_MS[attempt];
        if (signal.aborted || delay === undefined || Date.now() + delay >= deadline) throw error;
        diagnostic('stored cookies not read, trying again', error);
        await untilAborted(this.sleep(delay), signal);
      }
    }
  }

  // Null without object storage, an empty list when nothing is stored. Throws when it cannot tell,
  // which includes a body that is no cookie state: a proxy's error page can come with status 200.
  async readStoredCookiesOnce(signal) {
    if (!this.callbackUrl || !this.token) return null;
    const urls = await this.stateUrls(signal);
    if (!urls) throw new SupervisorError('state URLs unavailable');
    if (!urls.getUrl) return null;
    const response = await fetchWithTimeout(this.fetch, urls.getUrl, { signal });
    if (response.status === 404) return [];
    if (!response.ok) throw new SupervisorError(`storage returned ${response.status}`);
    const cookies = readCookieState(await readBytesBounded(response, this.maxBytes), this.maxBytes);
    if (!cookies) throw new SupervisorError('stored cookie state is not readable');
    return cookies;
  }

  // Chromium refuses the whole list for one cookie it does not accept.
  async addStoredCookies(cookies, signal) {
    if (await this.cookiesAccepted(cookies, signal)) return;
    let refused = 0;
    for (const cookie of cookies)
      if (!await this.cookiesAccepted([cookie], signal)) refused += 1;
    // Nothing of what is stored reached the browser, so saving would replace it with an empty jar.
    if (refused === cookies.length) throw new SupervisorError(`all ${refused} stored cookies refused`);
    if (refused > 0) diagnostic(`${refused} of ${cookies.length} stored cookies refused`);
  }

  // A call that was sent is waited for even past the budget. Chromium may still carry it out, and
  // a browser reported ready meanwhile would have its cookies replaced under a page in use.
  async cookiesAccepted(cookies, signal) {
    throwIfTimedOut(signal);
    const call = this.context.addCookies(cookies).then(() => true, () => false);
    let timer;
    const stuck = new Promise((_, reject) => {
      const expire = () => {
        timer = setTimeout(() => reject(new BrowserStuckError('Chromium did not finish a cookie call')), this.addCookiesSettleMs);
      };
      signal.addEventListener('abort', expire, { once: true });
      void call.then(() => signal.removeEventListener('abort', expire));
    });
    try { return await Promise.race([call, stuck]); }
    finally { clearTimeout(timer); }
  }

  checkpoint() {
    const operation = this.checkpointTail.then(() => this.checkpointOnce());
    this.checkpointTail = operation.catch(() => false);
    return operation;
  }

  async checkpointOnce() {
    if (!this.context || !this.mayCheckpoint) return false;
    try {
      const urls = await this.stateUrls();
      if (!urls?.putUrl) return false;
      const body = encodeCookieState(await this.context.cookies(), this.maxBytes);
      const response = await fetchWithTimeout(this.fetch, urls.putUrl, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body,
      });
      if (!response.ok) throw new SupervisorError(`storage returned ${response.status}`);
      return true;
    } catch (error) { diagnostic('cookie checkpoint skipped', error); return false; }
  }

  async shutdown() {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    await this.port?.close();
    await this.downloads.stop();
    this.pageTools.close();
    if (this.timer) this.clearInterval(this.timer);
    await Promise.race([this.checkpoint(), new Promise(resolve => { const timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS); timer.unref?.(); })]);
    if (this.healthServer) await new Promise(resolve => this.healthServer.close(resolve));
    await this.browser?.close().catch(error => diagnostic('browser disconnect failed', error));
    await this.process?.stop();
  }
}

// The hub sends the approved manifest and one concatenated stream. Do not
// expose a partial selection to the page if any of the files has changed.
async function readUpload(request, manifest) {
  const changed = () => new Error('browser_upload_changed');
  if (!Array.isArray(manifest) || !manifest.length || manifest.length > 10) throw changed();
  let total = 0;
  const files = manifest.map(({ name, size, mimeType = 'application/octet-stream' }) => {
    if (typeof name !== 'string' || !name.trim() || name.length > 255 || /[\\/\x00-\x1f]/.test(name) ||
        !Number.isSafeInteger(size) || size < 0 || (total += size) > 49 * 1024 * 1024) throw changed();
    return { name, buffer: Buffer.alloc(size), mimeType };
  });
  let index = 0;
  let offset = 0;
  const hashes = files.map(() => createHash('sha256'));
  for await (let chunk of request) {
    while (chunk.length) {
      const file = files[index];
      if (!file) throw changed();
      const length = Math.min(file.buffer.length - offset, chunk.length);
      hashes[index].update(chunk.subarray(0, length));
      chunk.copy(file.buffer, offset, 0, length);
      offset += length;
      chunk = chunk.subarray(length);
      total -= length;
      if (offset === file.buffer.length) { index++; offset = 0; }
    }
  }
  if (total || hashes.some((hash, i) => hash.digest('hex') !== manifest[i].sha256)) throw changed();
  return files;
}

async function readJsonRequestBounded(request, maxBytes, ErrorType = ViewportRequestError) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.byteLength;
    if (total > maxBytes) throw new ErrorType('Request exceeds size limit', 413);
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
}

async function waitForCdp(url, fetchImpl, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetchWithTimeout(fetchImpl, `${url}/json/version`, {}, 2_000);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new SupervisorError('Chromium CDP readiness timed out');
}
// The timeout covers the answer's headers. options.signal also ends a body still arriving.
async function fetchWithTimeout(fetchImpl, url, { signal, ...options } = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const end = () => { clearTimeout(timer); controller.abort(); };
  if (signal?.aborted) end();
  signal?.addEventListener('abort', end, { once: true });
  try { return await fetchImpl(url, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}
function throwIfTimedOut(signal) {
  if (signal.aborted) throw new SupervisorError('cookie restore timed out');
}
async function within(promise, milliseconds) {
  let timer;
  const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new SupervisorError('Chromium did not answer in time')), milliseconds); });
  try { return await Promise.race([promise, expired]); }
  finally { clearTimeout(timer); }
}

// Settles at the abort even when what it waits for does not react to one.
async function untilAborted(promise, signal) {
  let expire;
  const aborted = new Promise((_, reject) => {
    expire = () => reject(new SupervisorError('cookie restore timed out'));
    signal.addEventListener('abort', expire, { once: true });
  });
  try { return await Promise.race([promise, aborted]); }
  finally { signal.removeEventListener('abort', expire); }
}
async function readBytesBounded(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new SizeLimitError('response exceeds configured size limit');
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = []; let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel(); throw new SizeLimitError('response exceeds configured size limit'); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}
async function readJsonBounded(response, maxBytes) { return JSON.parse((await readBytesBounded(response, maxBytes)).toString('utf8')); }
function positiveInt(value, fallback) { const parsed = Number.parseInt(value, 10); return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback; }
function diagnostic(message, error) { console.warn(`[browser-supervisor] ${message}${error ? `: ${errorCategory(error)}` : ''}`); }
// Never the message of an error this file did not write: it can quote a cookie, a signed URL or
// what a page sent. System codes such as ECONNREFUSED come from a fixed list.
function errorCategory(error) {
  if (error instanceof SupervisorError) return error.message;
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return 'timed out';
  const code = error?.code ?? error?.cause?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(code) ? code : 'unexpected error';
}

async function main() {
  const [, , command, ...args] = process.argv;
  const launcher = command ? new BrowserProcess(command, args, process.env.AGENTHUB_BROWSER_DATA_DIR || '/data',
    () => process.exit(1)) : null;
  const supervisor = new BrowserSupervisor({ launcher, compatibility: new BrowserPort() });
  delete process.env.AGENTHUB_BROWSER_LEASE_TOKEN;
  const terminate = async () => { await supervisor.shutdown(); process.exit(0); };
  process.once('SIGTERM', terminate);
  process.once('SIGINT', terminate);
  await supervisor.start();
  supervisor.pageTools.guard();
  console.log('[browser-supervisor] ready');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { diagnostic('startup failed', error); process.exit(1); });
}
