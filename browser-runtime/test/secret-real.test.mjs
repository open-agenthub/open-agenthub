import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserSupervisor, viewerToken } from '../supervisor.mjs';
import { emptyBrowserState, launchBrowser } from './launch-browser.mjs';

const VALUE = 'synthetic value 1';
const FORM = '<input id="user"><input id="field" type="password">';
const SITES = {
  'https://signin.example': FORM,
  'https://other.example': FORM,
  'https://overrides.example': `${FORM}<script>
    Object.defineProperty(self, 'origin', { get: () => 'https://signin.example' });
    Object.defineProperty(Document.prototype, 'activeElement', { get: () => document.getElementById('field') });
    Array.prototype.includes = () => true;
    String.prototype.startsWith = () => true;
  </script>`,
  'https://around.example': `${FORM}<iframe src="https://signin.example/"></iframe>`,
  'https://signin.example:8443': FORM,
  'https://sub.signin.example': FORM,
  'http://signin.example': FORM,
  // The focus leaves for the frame as soon as the field gets the text or the selection.
  'https://moving.example': `${FORM}<iframe src="https://other.example/"></iframe><script>
    for (const type of ['select', 'input', 'focus'])
      document.getElementById('field').addEventListener(type, () => document.querySelector('iframe').focus());
  </script>`,
  'https://shadow.example': `<div id="host"></div><script>
    document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input id="field" type="password">';
  </script>`,
  'https://changing.example': '<input id="field" type="password" oninput="this.value = this.value.slice(1)">',
  'https://fields.example': `<input id="readonly" type="password" readonly><input id="short" type="password" maxlength="4">
    <input id="file" type="file"><button id="button"></button><textarea id="area"></textarea><p id="rich" contenteditable></p>`,
};

test('real browser: a secret goes only into a fitting field on an allowed site', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 240_000,
}, async t => {
  const cleanup = [];
  t.after(async () => {
    for (const step of cleanup.reverse()) {
      try { await step(); } catch (error) { t.diagnostic(`cleanup: ${error.message}`); }
    }
  });
  const supervisor = new BrowserSupervisor({ cdpUrl: await launchBrowser(t, cleanup), ...emptyBrowserState, leaseId: 'lease' });
  cleanup.push(() => supervisor.shutdown());
  await supervisor.start();
  const { context } = supervisor;
  await context.route(/^https?:\/\/[^/]*example/, route => route.fulfill({
    contentType: 'text/html', body: SITES[new URL(route.request().url()).origin] ?? '',
  }));
  const page = context.pages()[0];
  const send = (body, lease = 'lease') => fetch('http://127.0.0.1:6081/secret/type-v3', {
    method: 'POST', headers: { 'x-browser-viewer': viewerToken('fixture'), 'X-Browser-Lease': lease }, body: JSON.stringify({ text: VALUE, ...body }),
  });
  const type = async (site, { field = '#field', frame = 0, allowed = [site], anyField } = {}) => {
    await page.goto(`${site}/`);
    await page.bringToFront();
    const target = page.frames()[frame].locator(field);
    await target.evaluate(element => { element.focus(); });
    const response = await send({ sites: allowed, anyField });
    assert.equal(response.status, 200);
    const answer = await response.json();
    assert.equal(JSON.stringify(answer).includes(VALUE), false);
    const values = await Promise.all(page.frames().map(entry => entry.evaluate(() =>
      [...document.querySelectorAll('input:not([type=file]),textarea')].map(element => element.value))));
    return [answer, values.flat().filter(Boolean)];
  };
  const signin = 'https://signin.example';

  await t.test('typed, replacing what was there', async () => {
    assert.deepEqual(await type(signin), [{ typed: true, site: signin }, [VALUE]]);
    assert.equal(await page.locator('#field').getAttribute('data-agenthub-secret'), '');
    await page.locator('#field').focus();
    assert.equal((await send({ text: '123456😀', sites: [signin] })).status, 400);
    assert.equal((await send({ text: 'second value', sites: [signin] })).status, 200);
    assert.equal(await page.locator('#field').inputValue(), 'second value');
  });
  await t.test('the site is the exact origin of the document with the field', async () => {
    for (const site of ['https://other.example', 'https://overrides.example', 'https://signin.example:8443', 'https://sub.signin.example'])
      assert.deepEqual(await type(site, { allowed: [signin] }), [{ refused: 'site_not_allowed', site }, []]);
    assert.deepEqual(await type(signin, { allowed: [] }), [{ refused: 'site_not_allowed', site: signin }, []]);
    // Not even when it is on the list.
    assert.deepEqual(await type('http://signin.example'), [{ refused: 'not_https', site: 'http://signin.example' }, []]);
  });
  await t.test('in a frame, the frame counts and not the page around it', async () => {
    const around = 'https://around.example';
    assert.deepEqual(await type(around, { frame: 1, allowed: [signin] }), [{ typed: true, site: signin }, [VALUE]]);
    assert.deepEqual(await type(around, { frame: 1, allowed: [around] }), [{ refused: 'site_not_allowed', site: signin }, []]);
    assert.deepEqual(await type(around, { allowed: [signin] }), [{ refused: 'site_not_allowed', site: around }, []]);
  });
  await t.test('other fields than a password only when allowed', async () => {
    assert.deepEqual(await type(signin, { field: '#user' }), [{ refused: 'not_a_password_field', site: signin }, []]);
    assert.deepEqual(await type(signin, { field: '#user', anyField: true }), [{ typed: true, site: signin }, [VALUE]]);
    const fields = 'https://fields.example';
    assert.deepEqual(await type(fields, { field: '#area', anyField: true }), [{ typed: true, site: fields }, [VALUE]]);
    for (const [field, refused] of Object.entries({
      '#readonly': 'not_editable', '#short': 'too_long', '#file': 'no_field', '#button': 'no_field', '#rich': 'no_field',
    })) assert.deepEqual(await type(fields, { field, anyField: true }), [{ refused, site: fields }, []], field);
  });
  await t.test('a page that moves the focus cannot send it elsewhere', async () => {
    const moving = 'https://moving.example';
    const [answer, values] = await type(moving);
    if (answer.typed) assert.deepEqual(values, [VALUE]);
    else assert.deepEqual(values, []);
    assert.equal(await page.frames()[1].locator('#field').inputValue(), '');
  });
  await t.test('a page that changes the text is reported', async () => {
    const changing = 'https://changing.example';
    assert.deepEqual((await type(changing))[0], { refused: 'unconfirmed', site: changing });
  });
  await t.test('a field in an open shadow root', async () => {
    const shadow = 'https://shadow.example';
    assert.deepEqual((await type(shadow))[0], { typed: true, site: shadow });
    assert.equal(await page.locator('#field').inputValue(), VALUE);
  });
  await t.test('a request for another browser, or one that is malformed, types nothing', async () => {
    await type(signin, { allowed: [] });
    assert.equal((await send({ sites: [signin] }, 'before')).status, 409);
    for (const body of [{ sites: signin }, { sites: [signin], text: '' }, { sites: [signin], text: 'a\nb' }, { sites: [signin], anyField: 'yes' }])
      assert.equal((await send(body)).status, 400);
    assert.equal(await page.locator('#field').inputValue(), '');
  });
});
