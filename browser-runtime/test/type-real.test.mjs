import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserSession } from '../../agent-runtime/browser/session.mjs';
import { launchBrowser } from './launch-browser.mjs';

// The agent runtime's own Playwright, as in clipboard-real.test.mjs.
const agentPlaywright = new URL('../../agent-runtime/session-agent/node_modules/playwright-core/index.mjs', import.meta.url);

// Notes every event of the field, as a page that validates while typing would see it.
const RECORD = `<script>
  window.events = [];
  for (const type of ['focus', 'select', 'keydown', 'input', 'change', 'blur'])
    document.addEventListener(type, event => { if (event.target.id === 'field') events.push([type, event.inputType, event.data, event.target.value]); }, true);
</script>`;

const FIELDS = {
  text: ['<input id="field" value="before">', 'after'],
  'no type': ['<input id="field" type="unknown">', 'after'],
  'line breaks in one line': ['<input id="field">', 'one\ntwo'],
  password: ['<input id="field" type="password">', 'synthetic'],
  email: ['<input id="field" type="email">', 'a@example.com'],
  number: ['<input id="field" type="number" value="1">', ' 42 '],
  maxlength: ['<input id="field" maxlength="3">', 'after'],
  empty: ['<input id="field" value="before">', ''],
  textarea: ['<textarea id="field">before</textarea>', 'one\n\ntwo\n'],
  'other characters': ['<input id="field">', 'ä 漢字 👩‍💻 <b>&amp;</b>'],
  date: ['<input id="field" type="date">', '2026-12-31'],
  range: ['<input id="field" type="range">', '30'],
};

test('real browser: typing into fields', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 240_000,
}, async t => {
  const cleanup = [];
  t.after(async () => {
    for (const step of cleanup.reverse()) {
      try { await step(); } catch (error) { t.diagnostic(`cleanup: ${error.message}`); }
    }
  });
  const cdpEndpoint = await launchBrowser(t, cleanup);
  const session = new BrowserSession({ start: async () => ({ cdpEndpoint }) }, (await import(agentPlaywright.href)).chromium);
  cleanup.push(() => session.drop());
  await session.start();
  const { page } = session;
  const show = async html => { await page.goto('about:blank'); await page.setContent(html); };
  const type = async (text, submit, selector = '#field') =>
    session.type(session.refs.remember(await page.locator(selector).elementHandle()), text, submit);
  const value = () => page.locator('#field').inputValue();

  for (const [name, [html, text]] of Object.entries(FIELDS)) {
    await t.test(`same value, events and focus as Playwright's fill: ${name}`, async () => {
      const results = [];
      for (const fill of [() => page.locator('#field').fill(text), () => type(text)]) {
        await show(RECORD + html);
        await fill();
        const focused = await page.evaluate(() => document.activeElement.id);
        await page.locator('#field').blur();
        await page.waitForTimeout(100);
        const events = await page.evaluate(() => window.events);
        // The browser sends select on its own time, so its place differs from run to run.
        const [selected, others] = [true, false].map(select => events.filter(([type]) => (type === 'select') === select));
        results.push({ focused, value: await value(), selected: selected.length, events: others });
      }
      assert.deepEqual(results[1], results[0]);
      assert.equal(results[1].events.some(([type]) => type === 'change'), true);
    });
  }

  await t.test('a controlled field takes the text, and its button is enabled', async () => {
    // As React does it: the value is watched on the element, an input event whose value is the
    // watched one is dropped, and the field is set back to the state after every event.
    await show(`<input id="field"><button id="send" disabled></button><script>
      const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      let tracked = '', state = '';
      Object.defineProperty(field, 'value', { configurable: true, get() { return native.get.call(this); },
        set(next) { tracked = String(next); native.set.call(this, next); } });
      document.addEventListener('input', () => {
        if (native.get.call(field) === tracked) return;
        tracked = state = native.get.call(field).toUpperCase();
        field.value = state;
        send.disabled = !state;
      });
    </script>`);
    await type('after');
    assert.equal(await value(), 'AFTER');
    assert.equal(await page.locator('#send').isEnabled(), true);
  });

  await t.test('a list that opens on typing can be used, and Enter still submits', async () => {
    await show(`<form onsubmit="window.sent = field.value; return false"><input id="field" list="names"></form><ul></ul><script>
      field.addEventListener('input', () => { document.querySelector('ul').innerHTML = '<li onclick="field.value = this.textContent">after all</li>'; });
    </script>`);
    await type('after');
    await page.locator('li').click();
    assert.equal(await value(), 'after all');
    await type('after', true);
    assert.equal(await page.evaluate(() => window.sent), 'after');
  });

  await t.test('a field that passes the focus on gets the text, or the agent hears that it did not', async () => {
    await show(`<input id="field"><iframe srcdoc="<input id='inside'>"></iframe>`);
    const inside = page.frameLocator('iframe').locator('#inside');
    await inside.waitFor();
    for (const how of ['inner.focus()', 'setTimeout(() => inner.focus(), 0)']) {
      await page.evaluate(code => { field.onfocus = () => { const inner = document.querySelector('iframe').contentDocument.getElementById('inside'); eval(code); }; }, how);
      for (let round = 0; round < 10; round += 1) {
        await page.evaluate(() => { field.value = ''; field.blur(); });
        const failed = await type('after').then(() => false, error => error.message === 'browser_text_not_entered');
        assert.equal(await value(), failed ? '' : 'after', how);
        assert.equal(await inside.inputValue(), '', how);
      }
    }
  });

  await t.test('a field that is gone or takes no text is refused', async () => {
    await show('<input id="field">');
    const ref = session.refs.remember(await page.locator('#field').elementHandle());
    await page.evaluate(() => { field.outerHTML = '<input id="field">'; });
    await assert.rejects(session.type(ref, 'after'));
    assert.equal(await value(), '');
    await page.goto('about:blank');
    await assert.rejects(session.type(ref, 'after'), { message: 'stale_browser_reference' });
    // Together, because each one waits out the timeout.
    await show('<input id="a" readonly><input id="b" disabled><fieldset disabled><textarea id="c"></textarea></fieldset>');
    await Promise.all(['#a', '#b', '#c'].map(async selector => {
      await assert.rejects(type('after', false, selector), { name: 'TimeoutError' }, selector);
      assert.equal(await page.locator(selector).inputValue(), '');
    }));
  });

  await t.test('a rich editor gets the text as before, and a text that does not arrive is reported', async () => {
    const text = () => page.locator('#field').innerText();
    await show(`<div id="field" contenteditable><p>before</p></div><script>
      field.addEventListener('beforeinput', event => { event.preventDefault(); setTimeout(() => { field.innerHTML = '<h1>' + event.data.slice(2) + '</h1>'; }, 200); });
    </script>`);
    await type('# after all');
    assert.equal(await text(), 'after all');
    await show(`<div id="field" contenteditable>before</div><iframe srcdoc="<input id='inside'>"></iframe>`);
    await page.frameLocator('iframe').locator('#inside').waitFor();
    await page.evaluate(() => { field.onfocus = () => document.querySelector('iframe').contentDocument.getElementById('inside').focus(); });
    await assert.rejects(type('after'), { message: 'browser_text_not_entered' });
  });
});
