import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserSupervisor, viewerToken } from '../supervisor.mjs';
import { PageClient } from '../../agent-runtime/browser/page-client.mjs';
import { readPng } from '../png.mjs';
import { emptyBrowserState, launchBrowser } from './launch-browser.mjs';

// The agent runtime's own Playwright, as in clipboard-real.test.mjs.
const agentPlaywright = new URL('../../agent-runtime/session-agent/node_modules/playwright-core/index.mjs', import.meta.url);
const VALUE = 'synthetic value 1';
const SITE = 'https://signin.example';

// Every pixel of the field in the picture.
async function allGrey(data, page, name = 'field') {
  const { width, size, data: pixels } = await readPng(Buffer.from(data, 'base64'));
  const box = await page.locator('#field').boundingBox();
  for (let y = Math.ceil(box.y); y < Math.floor(box.y + box.height); y++)
    for (let x = Math.ceil(box.x); x < Math.floor(box.x + box.width); x++)
      for (let part = 0; part < 3; part++) assert.equal(pixels[y * (width * size + 1) + 1 + x * size + part], 128, `${name} at ${x},${y}`);
}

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
  const supervisor = new BrowserSupervisor({ cdpUrl: cdpEndpoint, ...emptyBrowserState, leaseId: 'lease' });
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
      const response = await fetch('http://127.0.0.1:6081/secret/type-v3', {
        method: 'POST', headers: { 'x-browser-viewer': viewerToken('fixture'), 'X-Browser-Lease': 'lease' }, body: JSON.stringify({ text, anyField, sites: [SITE] }),
      });
      assert.equal(response.status, 200);
      const { typed, site, refused } = await response.json();
      if (!typed) throw new Error(refused);
      return { typed: name, site };
    },
    page: body => supervisor.pageTools.handle(body),
  };
  const session = new PageClient(backend, (await import(agentPlaywright.href)).chromium);
  cleanup.push(() => session.drop());
  const seen = [];
  // As the MCP server does with every result.
  const run = async result => {
    const value = await result;
    seen.push(JSON.stringify(value));
    return value;
  };
  const fieldRef = async () => (await run(session.snapshot())).elements.find(element => element.name === 'Password').ref;

  await run(session.navigate(`${SITE}/`));
  const ref = await fieldRef();
  const empty = await session.screenshot();
  assert.deepEqual(await run(session.typeSecret(ref, 'shop-login')), { typed: ref, secret: 'shop-login', site: SITE, submitted: false });
  assert.equal(await supervisor.context.pages()[0].locator('#field').inputValue(), VALUE);
  const snapshot = await run(session.snapshot());
  assert.equal(snapshot.title, 'typed [secret]');
  assert.match(snapshot.text, /typed \[secret\]/);
  await run(session.tabs('list'));

  await t.test('a screenshot covers the field, also once the page shows the password', async () => {
    const page = supervisor.context.pages()[0];
    await page.evaluate(() => { document.querySelector('p').textContent = ''; document.title = ''; document.activeElement.blur(); });
    const dots = (await session.screenshot()).data;
    await page.evaluate(() => { document.querySelector('#field').type = 'text'; });
    const shown = (await page.screenshot()).toString('base64');
    const covered = (await session.screenshot()).data;
    assert.notEqual(dots, empty.data);
    assert.notEqual(shown, covered);
    await allGrey(covered, page);
    // Another value is not known by its text, but the field is.
    await page.evaluate(() => { document.querySelector('#field').value = 'something else'; });
    await allGrey((await session.screenshot()).data, page);
  });

  await t.test('a picture covers the value where the page repeats it (#1027)', async () => {
    const page = supervisor.context.pages()[0];
    const repeat = text => page.evaluate(text => { document.querySelector('p').textContent = 'You entered ' + text; }, text);
    await repeat(VALUE);
    const open = (await page.screenshot()).toString('base64');
    const covered = (await session.screenshot()).data;
    assert.notEqual(covered, open);
    // Under the cover, letters make no difference.
    await page.evaluate(() => { document.querySelector('p').style.webkitTextFillColor = 'red'; });
    assert.equal((await session.screenshot()).data, covered);
    await page.evaluate(() => { document.querySelector('p').textContent = ''; });
  });

  await t.test('a part of a long page covers the value at its place in the part (#1204)', async () => {
    const page = supervisor.context.pages()[0];
    await page.evaluate(value => {
      const box = document.createElement('div');
      box.id = 'long';
      box.innerHTML = `<div style="height:3000px"></div><b style="color:#f00">${value}</b><div style="height:2000px"></div>`;
      document.body.append(box);
    }, VALUE);
    const at = Math.round(await page.evaluate(() => document.querySelector('#long b').getBoundingClientRect().y + scrollY)) - 1900;
    const { data, part, parts } = await session.screenshot('png', true, 2);
    assert.deepEqual([part, parts], [2, 3]);
    const { width, size, data: pixels } = await readPng(Buffer.from(data, 'base64'));
    const pixel = (x, y) => [...pixels.subarray(y * (width * size + 1) + 1 + x * size).subarray(0, 3)];
    assert.deepEqual([pixel(20, at + 5), pixel(20, at - 20), pixel(20, at + 50)], [[128, 128, 128], [255, 255, 255], [255, 255, 255]]);
    for (let y = 0; y < 2000; y++) for (let x = 0; x < width; x++) {
      const [red, green] = pixel(x, y);
      assert.ok(red - green < 9, `a rest of the value at ${x},${y}`);
    }
    await page.evaluate(() => document.querySelector('#long').remove());
  });

  await t.test('the content of a filled field is in no snapshot or screenshot at the minimum length', async () => {
    secret = { text: '47110000', anyField: true };
    for (const html of ['<input id="field" type="password" aria-label="Password">', '<input id="field" aria-label="Password">',
      '<input id="field" type="tel" name="Password">', '<textarea id="field" aria-label="Password"></textarea>', '<textarea id="field" name="Password"></textarea>']) {
      await run(session.navigate(`${SITE}/`));
      await supervisor.context.pages()[0].setContent(html);
      await run(session.snapshot());
      await run(session.typeSecret(await fieldRef(), 'shop-login'));
      const field = supervisor.context.pages()[0].locator('#field');
      assert.equal(await field.inputValue(), '47110000');
      const snapshot = await run(session.snapshot());
      assert.equal(JSON.stringify([snapshot.title, snapshot.text, snapshot.elements.map(({ name }) => name)]).includes('47110000'), false, html);
      await field.evaluate(element => element.blur());
      await allGrey((await session.screenshot()).data, supervisor.context.pages()[0], html);
    }
    secret = { text: VALUE, anyField: false };
  });

  await t.test('submitted with Enter, the address is masked too', async () => {
    await run(session.navigate(`${SITE}/`));
    await run(session.typeSecret(await fieldRef(), 'shop-login', true));
    await supervisor.context.pages()[0].waitForURL(/synthetic/);
    assert.match(JSON.stringify(await run(session.tabs('list'))), /\[secret\]/);
  });

  await t.test('on another website it stays out', async () => {
    await run(session.navigate('https://other.example/'));
    await assert.rejects(session.typeSecret(await fieldRef(), 'shop-login'), { message: 'site_not_allowed' });
    assert.equal(await supervisor.context.pages()[0].locator('#field').inputValue(), '');
  });

  assert.equal(seen.some(result => result.includes('synthetic')), false);
});
