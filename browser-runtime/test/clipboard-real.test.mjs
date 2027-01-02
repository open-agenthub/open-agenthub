import { viewerToken } from '../supervisor.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { BrowserSupervisor } from '../supervisor.mjs';
import { connectBrowser } from '../../agent-runtime/browser/connection.mjs';
import { launchBrowser } from './launch-browser.mjs';

// The agent side connects with the agent runtime's own playwright-core, as the browser MCP in a
// pod does. With this package's copy instead, the agent runtime moved to 1.66.1 while this test
// still connected 1.65.2, and the emulated focus that broke the clipboard went unnoticed (#740).
// CI installs session-agent before running this suite.
const agentPlaywright = new URL('../../agent-runtime/session-agent/node_modules/playwright-core/index.mjs', import.meta.url);
async function agentEngine() {
  try { return (await import(agentPlaywright.href)).chromium; }
  catch (error) { throw new Error(`Install agent-runtime/session-agent first (npm ci): ${error.message}`); }
}

// The unit fake cannot expose focus emulation: it supplies exactly one focused tab.
// Run this against a real browser with its initial blank tab still open.
test('real clipboard HTTP requests target the visible tab with both CDP clients connected', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE,
  // Covers a slow but healthy run. With its 2 CPUs shared by 112 busy threads, a pod took 7–22 s to
  // CDP and 54–109 s for the whole test (20 runs). A browser that never starts already fails at
  // BROWSER_READY_MS, so this bound only waits that long for a test that is making progress.
  timeout: 240_000,
}, async t => {
  // Undone in reverse: the agent's CDP client, the supervisor (it holds the fixed port 6081, which
  // the next run needs), the browser, then its profile. One hook keeps that order explicit.
  const cleanup = [];
  t.after(async () => {
    for (const step of cleanup.reverse()) {
      try { await step(); } catch (error) { t.diagnostic(`cleanup: ${error.message}`); }
    }
  });
  const endpoint = await launchBrowser(t, cleanup);
  const supervisor = new BrowserSupervisor({ cdpUrl: endpoint, token: 'lease-secret' });
  cleanup.push(() => supervisor.shutdown());
  await supervisor.start();
  const page = await supervisor.context.newPage();
  await page.setContent('<textarea></textarea><iframe srcdoc="<textarea></textarea>"></iframe>');
  await page.bringToFront();
  await page.locator('textarea').click();

  const exercise = async locator => {
    await locator.click();
    await locator.fill('');
    const response = await fetch('http://127.0.0.1:6081/clipboard/paste', {
      method: 'POST', headers: { 'x-browser-viewer': viewerToken('lease-secret') }, body: JSON.stringify({ text: 'local text\nsecond line' }),
    });
    assert.equal(response.status, 204);
    assert.equal(await locator.inputValue(), 'local text\nsecond line');
    await locator.evaluate(element => element.select());
    for (const cut of [false, true]) {
      const copied = await fetch('http://127.0.0.1:6081/clipboard/copy', {
        method: 'POST', headers: { 'x-browser-viewer': viewerToken('lease-secret') }, body: JSON.stringify({ cut }),
      });
      assert.equal(copied.status, 200);
      assert.deepEqual(await copied.json(), { text: 'local text\nsecond line' });
    }
    assert.equal(await locator.inputValue(), '');
  };

  await exercise(page.locator('textarea'));
  const agent = await connectBrowser(await agentEngine(), endpoint);
  cleanup.push(() => agent.close());
  await exercise(page.locator('textarea'));
  await exercise(page.frameLocator('iframe').locator('textarea'));
});

test('real browser: with no page focused, the clipboard takes the tab switched to last (#740)', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE,
  timeout: 240_000,
}, async t => {
  const cleanup = [];
  t.after(async () => {
    for (const step of cleanup.reverse()) {
      try { await step(); } catch (error) { t.diagnostic(`cleanup: ${error.message}`); }
    }
  });
  const endpoint = await launchBrowser(t, cleanup);
  const supervisor = new BrowserSupervisor({ cdpUrl: endpoint, token: 'lease-secret' });
  cleanup.push(() => supervisor.shutdown());
  await supervisor.start();
  const agent = await connectBrowser(await agentEngine(), endpoint);
  cleanup.push(() => agent.close());
  const first = supervisor.context.pages()[0];
  const second = await supervisor.context.newPage();
  const third = await supervisor.context.newPage();
  for (const viewed of [second, first, third, second]) {
    await viewed.bringToFront();
    const fronts = await supervisor.frontPages();
    // Not deepEqual: to print the difference between two pages, Node walks the whole browser connection and needs
    // more than 12 GB.
    assert.deepEqual(fronts.map(page => page === viewed), [true]);
  }
});

// Pages served under names of their own, so that a frame of another site gets its own process.
const FIELD = '<input id="field">';
const OVERRIDES = `<script>
  Document.prototype.hasFocus = () => true;
  document.hasFocus = () => true;
  Object.defineProperty(Document.prototype, 'visibilityState', { get: () => 'visible' });
  Object.defineProperty(Document.prototype, 'activeElement', { get: () => document.getElementById('field') });
  Object.defineProperty(HTMLInputElement.prototype, 'selectionStart', { get: () => 0 });
  Object.defineProperty(HTMLInputElement.prototype, 'value', { get: () => 'from the page' });
</script>`;
const SITES = {
  'plain.example/': FIELD,
  'other.example/': FIELD,
  'overrides.example/': FIELD + OVERRIDES,
  'script-focus.example/': `${FIELD}${OVERRIDES}<script>document.getElementById('field').focus(); window.focus();</script>`,
  'named.example/': `${FIELD}<img name="activeElement"><form name="hasFocus"></form><form name="getSelection"></form>`,
  'framed.example/': `${FIELD}<iframe src="https://overrides.example/"></iframe>`,
  'frames.example/': `${FIELD}<iframe src="https://nested.example/"></iframe>`,
  'nested.example/': `${FIELD}<iframe src="https://plain.example/"></iframe>`,
  'shadow.example/': `<div id="host"></div><script>
    document.getElementById('host').attachShadow({ mode: 'closed' }).innerHTML = '<iframe src="https://plain.example/"></iframe>';
  </script>`,
};

// Starts the browser with the supervisor and the agent's client, the sites above and helpers.
async function start(t, { fold = true } = {}) {
  const cleanup = [];
  t.after(async () => {
    for (const step of cleanup.reverse()) {
      try { await step(); } catch (error) { t.diagnostic(`cleanup: ${error.message}`); }
    }
  });
  const endpoint = await launchBrowser(t, cleanup);
  const supervisor = new BrowserSupervisor({ cdpUrl: endpoint, token: 'lease-secret' });
  // A second window is otherwise turned into a tab.
  if (!fold) supervisor.keepInFirstWindow = async () => false;
  cleanup.push(() => supervisor.shutdown());
  await supervisor.start();
  const { context } = supervisor;
  await context.route('https://**/*', route => {
    const url = new URL(route.request().url());
    return route.fulfill({ contentType: 'text/html', body: SITES[url.host + url.pathname] ?? '' });
  });
  let blank = context.pages()[0];
  const agent = await connectBrowser(await agentEngine(), endpoint);
  cleanup.push(() => agent.close());
  return {
    supervisor, context,
    async open(site) {
      const page = blank ?? await context.newPage();
      blank = undefined;
      await page.goto(`https://${site}/`);
      return page;
    },
    async use(page, frame = page) {
      await page.bringToFront();
      await frame.locator('#field').click();
      return frame.locator('#field');
    },
  };
}
const send = (action, body) => fetch(`http://127.0.0.1:6081/clipboard/${action}`, { method: 'POST', headers: { 'x-browser-viewer': viewerToken('lease-secret') }, body: JSON.stringify(body) });
async function pasteInto(field, others) {
  assert.equal((await send('paste', { text: 'pasted' })).status, 204);
  // Playwright reads a field outside the page's own scripts.
  assert.equal(await field.inputValue(), 'pasted');
  for (const other of others) assert.equal(await other.locator('#field').inputValue(), '');
  await field.evaluate(element => element.select());
  for (const cut of [false, true]) {
    const response = await send('copy', { cut });
    assert.deepEqual([response.status, await response.json()], [200, { text: 'pasted' }]);
  }
  assert.equal(await field.inputValue(), '');
}
const real = { skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 240_000 };

test('real browser: the clipboard follows the tab in use, whatever other tabs report', real, async t => {
  const { open, use } = await start(t);
  const before = await open('overrides.example');
  await use(before);
  const scripted = await open('script-focus.example');
  const plain = await open('plain.example');
  const named = await open('named.example');
  const after = await open('overrides.example');
  await use(after);
  const all = [before, scripted, plain, named, after];
  for (const page of [plain, named, plain]) {
    const field = await use(page);
    await pasteInto(field, all.filter(other => other !== page));
  }
});

test('real browser: the clipboard follows the focus into a frame and out of it', real, async t => {
  const { open, use } = await start(t);
  const framed = await open('framed.example');
  const frame = framed.frames().find(entry => entry.url() === 'https://overrides.example/');
  await use(framed, frame);
  await pasteInto(await use(framed), [frame]);
  await pasteInto(await use(framed, frame), [framed]);

  const outer = await open('frames.example');
  const nested = outer.frames().find(entry => entry.url() === 'https://nested.example/');
  const inner = outer.frames().find(entry => entry.url() === 'https://plain.example/');
  for (const used of [inner, nested, outer])
    await pasteInto(await use(outer, used), [inner, nested, outer, framed, frame].filter(other => other !== used));

  const shadow = await open('shadow.example');
  await pasteInto(await use(shadow, shadow.frames()[1]), [outer, framed]);
});

test('real browser: with two windows the clipboard follows the one in use', real, async t => {
  const { supervisor, context, open, use } = await start(t, { fold: false });
  const first = await open('overrides.example');
  await use(first);
  const opened = context.waitForEvent('page');
  const session = await supervisor.browser.newBrowserCDPSession();
  await session.send('Target.createTarget', { url: 'about:blank', newWindow: true });
  const second = await opened;
  await second.goto('https://plain.example/');
  assert.notEqual(await supervisor.windowOf(first), await supervisor.windowOf(second));
  await pasteInto(await use(second), [first]);
  await pasteInto(await use(first), [second]);
});

test('real browser: a tab left behind keeps out of the way, even if it still has focus of its own', real, async t => {
  const { supervisor, open, use } = await start(t);
  const behind = await open('plain.example');
  const front = await open('other.example');
  await use(front);
  // Input over CDP leaves a tab reporting focus, without bringing it to the front.
  await behind.locator('#field').fill('typed behind');
  const session = await supervisor.context.newCDPSession(behind);
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  assert.equal(await behind.evaluate(() => document.hasFocus()), true);
  await behind.locator('#field').evaluate(element => { element.value = ''; });
  await pasteInto(front.locator('#field'), [behind]);
});

test('real browser: a tab that does not answer keeps nobody from using another one', real, async t => {
  const { open, use } = await start(t);
  const stuck = await open('other.example');
  await use(stuck);
  void stuck.evaluate(() => { for (;;); }).catch(() => undefined);
  await pasteInto(await use(await open('plain.example')), []);
});

// Focus set by a script in the first tab of a new browser is not the browser's focus: the documents
// have an active element and report no focus, as with the focus in the address bar.
for (const pageFocus of [true, false]) {
  test(`real browser: a document replaced between the two reads gets nothing, ${pageFocus ? 'page focused' : 'focus outside the page'}`, real, async t => {
    const { supervisor, open } = await start(t);
    const page = await open('frames.example');
    const locate = supervisor.locateFocus;
    let change;
    let states = [];
    supervisor.locateFocus = async function (opened) {
      if (states.length === 1) await change?.();
      const found = await locate.call(this, opened);
      states.push(JSON.parse(found.key)[0]);
      return found;
    };
    const paste = async (frame, meanwhile) => {
      if (pageFocus) await page.bringToFront();
      await page.evaluate(() => document.activeElement?.blur());
      await frame.locator('#field').evaluate(element => element.focus());
      states = [];
      change = meanwhile;
      return (await send('paste', { text: 'pasted' })).status;
    };
    const nested = () => page.frames().find(entry => entry.parentFrame() === page.mainFrame());
    const valueIn = frame => frame.locator('#field').inputValue();

    // Same site and same frame, so neither the frame's id nor its process changes.
    for (const [used, reloaded] of [[page, page], [nested, page], [nested, nested]]) {
      const frame = () => typeof used === 'function' ? used() : used;
      const moving = typeof reloaded === 'function' ? reloaded() : reloaded;
      assert.equal(await paste(frame(), () => moving.goto(moving.url())), 409);
      assert.equal(states[0], pageFocus);
      await nested().waitForLoadState();
      assert.equal(await valueIn(page), '');
      assert.equal(await valueIn(nested()), '');
    }

    // A frame that has no part in it may go.
    assert.equal(await paste(page, () => page.locator('iframe').evaluate(element => element.remove())), 204);
    assert.deepEqual(states, [pageFocus, pageFocus]);
    assert.equal(await valueIn(page), 'pasted');

    // Text that went in gives the page the focus, so this comes last.
    await page.goto(page.url());
    assert.equal(await paste(nested()), 204);
    assert.equal(await valueIn(nested()), 'pasted');
  });
}

test('real browser: with the focus outside the page, a frame in a closed shadow root is not guessed', real, async t => {
  const { open } = await start(t);
  const page = await open('shadow.example');
  const frame = page.frames()[1];
  await frame.locator('#field').evaluate(element => element.focus());
  assert.equal((await send('paste', { text: 'pasted' })).status, 409);
  await page.bringToFront();
  assert.equal((await send('paste', { text: 'pasted' })).status, 204);
  assert.equal(await frame.locator('#field').inputValue(), 'pasted');
});

test('real browser: a frame that does not answer matters only when the focus is in it', real, async t => {
  const { open, use } = await start(t);
  const page = await open('framed.example');
  const frame = page.frames()[1];
  await use(page, frame);
  void frame.evaluate(() => { for (;;); }).catch(() => undefined);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal((await send('paste', { text: 'pasted' })).status, 409);
  await page.locator('#field').evaluate(element => element.focus());
  assert.equal((await send('paste', { text: 'pasted' })).status, 204);
  assert.equal(await page.locator('#field').inputValue(), 'pasted');
});
