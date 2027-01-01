import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserSupervisor, viewerToken } from '../supervisor.mjs';
import { launchBrowser } from './launch-browser.mjs';

test('a fresh browser keeps sign-in cookies and waits for page preparation', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 90000
}, async t => {
  const cleanup = [];
  async function stop() {
    while (cleanup.length) await cleanup.pop()();
  }
  t.after(stop);
  const compatibility = { open: () => assert.fail('Unexpected compatibility port'), close: async () => {} };
  let cookies;
  let available = true;
  const text = 'fixture ' + 'q'.repeat(3200);
  const callbackUrl = 'https://example.com/state';
  async function start() {
    const cdpUrl = await launchBrowser(t, cleanup);
    const supervisor = new BrowserSupervisor({ cdpUrl, compatibility, healthPort: 0, leaseId: 'running',
      token: 'browser', callbackUrl, fetch: async (url, options) => {
        if (url.startsWith(cdpUrl)) return fetch(url, options);
        if (url.startsWith(callbackUrl)) assert.equal(options.headers['X-Browser-Token'], 'browser');
        if (url === callbackUrl + '/values') return available
          ? Response.json({ restricted: true, entries: cookies ? [{ name: 'login', text, sites: ['https://example.com'] }] : [] }) : new Response('', { status: 503 });
        if (url === callbackUrl) return Response.json({ getUrl: 'https://example.com/get', putUrl: 'https://example.com/put' });
        if (options.method === 'PUT') { cookies = options.body; return new Response(); }
        return cookies ? new Response(cookies) : new Response(null, { status: 404 });
      }
    });
    cleanup.push(() => supervisor.shutdown());
    await supervisor.start();
    return supervisor;
  }

  const first = await start();
  await first.context.addCookies([{ name: 'signed-in', value: 'yes', url: 'https://example.com/' }]);
  await stop();
  assert.ok(cookies);

  available = false;
  const second = await start();
  assert.equal((await second.context.cookies('https://example.com/'))[0].value, 'yes');
  const page = second.context.pages()[0];
  await page.route('https://example.com/**', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }));
  await page.goto('https://example.com/');
  await page.setContent('<title>' + text + '</title><button aria-label="' + text + '">Open</button>');
  const call = async (body, route = '/page') => {
    const result = await fetch('http://127.0.0.1:' + second.healthServer.address().port + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-browser-viewer': viewerToken('browser'), 'X-Browser-Lease': 'running' },
      body: JSON.stringify(body)
    });
    return result.json();
  };
  const { clientId } = await call({ action: 'open' });
  assert.deepEqual(await call({ clientId, action: 'snapshot' }), { error: 'browser_text_unavailable' });
  available = true;
  const { value } = await call({ clientId, action: 'snapshot' });
  assert.equal(value.title, '[secret:login]');
  assert.equal(value.elements[0].name, '[secret:login]');
  async function checkDialog(expected) {
    await page.setContent('<iframe srcdoc="<body></body>"></iframe>');
    const opened = page.waitForEvent('dialog', { timeout: 5000 });
    const done = page.frames()[1].evaluate(message => alert(message), text);
    const dialog = await opened;
    try {
      const { pending } = await call({}, '/dialog');
      assert.ok(pending.message === expected, 'the frame uses its document origin');
    } finally { await dialog.dismiss(); await done; }
  }
  await checkDialog('[secret:login]');
  const another = await second.context.newPage();
  await another.route('https://example.com/**', route => route.fulfill({ contentType: 'text/html', body: '<title>' + text + '</title>' }));
  await another.goto('https://example.com/');
  await page.route('https://other.example.com/**', route => route.fulfill({ contentType: 'text/html', body: '<title>' + text + '</title>' }));
  await page.goto('https://other.example.com/');
  assert.equal((await call({ clientId, action: 'snapshot' })).value.title, text);
  await checkDialog(text);
  const tabs = (await call({ clientId, action: 'tabs', tab: 'list' })).value;
  assert.equal(tabs[1].title, '[secret:login]');
});
