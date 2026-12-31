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
    const pages = {
      'to a frame': [`<input id="field"><iframe srcdoc="<input id='other'>"></iframe>`, "document.querySelector('iframe').contentDocument.getElementById('other')"],
      'to a field of the same document': ['<input id="field"><input id="other">', "document.getElementById('other')"],
      'inside a shadow root': [`<div id="host"></div><script>
        host.attachShadow({ mode: 'open' }).innerHTML = '<input id="field"><input id="other">';
      </script>`, "document.getElementById('host').shadowRoot.getElementById('other')"],
    };
    for (const [name, [html, other]] of Object.entries(pages)) {
      await show(html);
      await page.waitForFunction(code => eval(code), other);
      const field = page.locator('#field');
      for (const [how, sync] of [[`${other}.focus()`, true], [`setTimeout(() => ${other}.focus(), 0)`, false]]) {
        await field.evaluate((element, code) => { element.onfocus = () => eval(code); }, how);
        for (let round = 0; round < 10; round += 1) {
          await field.evaluate(element => { element.value = ''; element.blur(); });
          const error = await type('after').then(() => undefined, failure => failure.message);
          assert.equal(error, sync ? 'browser_text_not_entered' : undefined, `${name}: ${how}`);
          assert.equal(await field.inputValue(), sync ? '' : 'after');
          assert.equal(await page.evaluate(code => eval(code).value, other), '', `${name}: ${how}`);
        }
      }
    }
  });

  await t.test('the answer says when the field kept less, or when that is not clear', async () => {
    await show('<input id="field" maxlength="3">');
    assert.deepEqual(await type('after').then(({ shortenedTo, note }) => [shortenedTo, note.includes('after')]), [3, false]);
    await show('<textarea id="field" maxlength="5"></textarea>');
    assert.equal((await type('after')).shortenedTo, undefined);
    for (const html of [
      '<input id="field" maxlength="0">',
      '<input id="field" oninput="this.value = \'\'">',
      '<input id="field" value="before" oninput="this.value = \'before\'">',
    ]) {
      await show(html);
      await assert.rejects(type('after'), { message: 'browser_text_unconfirmed' }, html);
    }
    await show('<input id="field" value="after">');
    await type('after');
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

  await t.test('a rich editor gets the text as before, and what it holds is compared', async () => {
    // What the editor makes of the text, or null for one that keeps its content.
    const editor = async (before, render, text) => {
      await show('<div id="field" contenteditable></div>');
      await page.evaluate(([html, code]) => {
        field.innerHTML = html;
        field.addEventListener('beforeinput', event => {
          event.preventDefault();
          const next = eval(code)(event.data);
          if (next !== null) setTimeout(() => { field.innerHTML = next; }, 200);
        });
      }, [before, render]);
      return type(text).then(() => 'typed', error => error.message);
    };
    const same = 'text => text', none = 'text => null';
    for (const [before, render, text, expected] of [
      ['<p>before</p>', same, 'after', 'typed'],
      ['', "text => '<h1>' + text.slice(2) + '</h1>'", '# after all', 'typed'],
      ['', 'text => text.toUpperCase()', 'Blue', 'typed'],
      ['', 'text => text.replace(/"(.*)"/, "\u201c$1\u201d").replace(/\\n/g, "<br>")', 'one "two"\nthree', 'typed'],
      ['', same, '👍', 'typed'],
      ['', same, '...', 'typed'],
      ['<p>after</p>', none, 'after', 'typed'],
      ['Previous title', none, 'Previous title plus', 'browser_text_unconfirmed'],
      ['Previous title plus', none, 'Previous title', 'browser_text_unconfirmed'],
      ['before', none, 'after', 'browser_text_unconfirmed'],
      ['before', none, '👍', 'browser_text_unconfirmed'],
      ['', none, '👍', 'browser_text_unconfirmed'],
      ['', "text => '<img alt=thumb>'", '👍', 'browser_text_unconfirmed'],
    ]) assert.equal(await editor(before, render, text), expected, JSON.stringify([before, render, text]));

    // Without a handler of its own, and emptied.
    await show('<div id="field" contenteditable><p>before</p></div>');
    await type('one\ntwo');
    assert.equal(await page.locator('#field').innerHTML(), '<p>one</p><p>two</p>');
    await type('');
    assert.equal((await page.locator('#field').innerText()).trim(), '');
  });
});
