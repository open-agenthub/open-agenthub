import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserSupervisor } from '../supervisor.mjs';
import { BrowserSession } from '../../agent-runtime/browser/session.mjs';
import { launchBrowser } from './launch-browser.mjs';

// The agent runtime's own Playwright, as in clipboard-real.test.mjs.
const agentPlaywright = new URL('../../agent-runtime/session-agent/node_modules/playwright-core/index.mjs', import.meta.url);
const VALUE = 'synthetic value 1';
const SITE = 'https://signin.example';

test('real browser: the agent types a secret by its name and never sees the value', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 240_000,
}, async t => {
  const cleanup = [];
  t.after(async () => {
    for (const step of cleanup.reverse()) {
      try { await step(); } catch (error) { t.diagnostic(`cleanup: ${error.message}`); }
    }
  });
  const cdpEndpoint = await launchBrowser(t, cleanup);
  const supervisor = new BrowserSupervisor({ cdpUrl: cdpEndpoint, leaseId: 'lease' });
  cleanup.push(() => supervisor.shutdown());
  await supervisor.start();
  await supervisor.context.route('https://**/*', route => route.fulfill({ contentType: 'text/html', body: `
    <form><input id="field" name="p" type="password" aria-label="Password"></form>
    <button onclick="field.type = 'text'">Show</button><p></p>
    <script>field.oninput = () => { document.title = document.querySelector('p').textContent = 'typed ' + field.value; }</script>` }));

  let secret = { text: VALUE, anyField: false };
  // In place of the hub: it has the value, and passes it to the browser only.
  const backend = {
    start: async () => ({ cdpEndpoint }),
    async typeSecret(name) {
      assert.equal(name, 'shop-login');
      const { text, anyField } = secret;
      const response = await fetch('http://127.0.0.1:6081/secret/type-v2', {
        method: 'POST', headers: { 'X-Browser-Lease': 'lease' }, body: JSON.stringify({ text, anyField, sites: [SITE] }),
      });
      assert.equal(response.status, 200);
      const { typed, site, refused } = await response.json();
      if (!typed) throw new Error(refused);
      return { typed: name, site };
    },
    maskTexts: async texts => texts.map(text => text.replaceAll(VALUE, '[secret]').replaceAll('synthetic+value+1', '[secret]')),
  };
  const session = new BrowserSession(backend, (await import(agentPlaywright.href)).chromium);
  cleanup.push(() => session.drop());
  const seen = [];
  // As the MCP server does with every result.
  const run = async result => {
    const value = await session.masked(await result);
    seen.push(JSON.stringify(value));
    return value;
  };
  const fieldRef = async () => (await run(session.snapshot())).elements.find(element => element.name === 'Password').ref;

  await run(session.navigate(`${SITE}/`));
  const ref = await fieldRef();
  const empty = await session.screenshot();
  assert.deepEqual(await run(session.typeSecret(ref, 'shop-login')), { typed: ref, secret: 'shop-login', site: SITE, submitted: false });
  assert.equal(await session.page.locator('#field').inputValue(), VALUE);
  const snapshot = await run(session.snapshot());
  assert.equal(snapshot.title, 'typed [secret]');
  assert.match(snapshot.text, /typed \[secret\]/);
  await run(session.tabs('list'));

  await t.test('a screenshot covers the field, also once the page shows the password', async () => {
    const page = session.page;
    await page.evaluate(() => { document.querySelector('p').textContent = ''; document.title = ''; document.activeElement.blur(); });
    const dots = (await session.screenshot()).data;
    await page.evaluate(() => { document.querySelector('#field').type = 'text'; });
    const shown = (await page.screenshot()).toString('base64');
    const covered = (await session.screenshot()).data;
    assert.notEqual(dots, empty.data);
    assert.notEqual(shown, covered);
    // Covered, another value makes no difference.
    await page.evaluate(() => { document.querySelector('#field').value = 'something else'; });
    assert.equal((await session.screenshot()).data, covered);
  });

  // Too short to be masked in a text, so nothing may read it from the field in the first place.
  await t.test('the content of a filled field is in no snapshot or screenshot, however short it is', async () => {
    secret = { text: '4711', anyField: true };
    for (const html of ['<input id="field" type="password" aria-label="Password">', '<input id="field" aria-label="Password">',
      '<input id="field" type="tel" name="Password">', '<textarea id="field" aria-label="Password"></textarea>', '<textarea id="field" name="Password"></textarea>']) {
      await run(session.navigate(`${SITE}/`));
      await session.page.setContent(html);
      await run(session.snapshot());
      await run(session.typeSecret(await fieldRef(), 'shop-login'));
      const field = session.page.locator('#field');
      assert.equal(await field.inputValue(), '4711');
      const snapshot = await run(session.snapshot());
      assert.equal(JSON.stringify([snapshot.title, snapshot.text, snapshot.elements.map(({ name }) => name)]).includes('4711'), false, html);
      await field.evaluate(element => element.blur());
      const covered = (await session.screenshot()).data;
      await field.evaluate(element => { element.value = ''; });
      assert.equal((await session.screenshot()).data, covered, html);
    }
    secret = { text: VALUE, anyField: false };
  });

  await t.test('submitted with Enter, the address is masked too', async () => {
    await run(session.navigate(`${SITE}/`));
    await run(session.typeSecret(await fieldRef(), 'shop-login', true));
    await session.page.waitForURL(/synthetic/);
    assert.match(JSON.stringify(await run(session.tabs('list'))), /p=\[secret\]/);
  });

  await t.test('on another website it stays out', async () => {
    await run(session.navigate('https://other.example/'));
    await assert.rejects(session.typeSecret(await fieldRef(), 'shop-login'), { message: 'site_not_allowed' });
    assert.equal(await session.page.locator('#field').inputValue(), '');
  });

  assert.equal(seen.some(result => result.includes('synthetic')), false);
});
