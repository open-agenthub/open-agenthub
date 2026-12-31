import test from 'node:test';
import assert from 'node:assert/strict';
import { PageText } from '../page-text.mjs';
import { BrowserSupervisor } from '../supervisor.mjs';

test('page text retains earlier entries and covers common presentation formats', () => {
  const page = new PageText();
  const first = 'Example  ü +!&="';
  assert.equal(page.mask(first), first);
  page.remember(first, 'first');
  page.remember('second value', 'second');
  assert.equal(page.mask('Welcome ' + first), 'Welcome [secret:first]');
  assert.equal(page.mask('another second value'), 'another [secret:second]');
  for (const variant of [first.toUpperCase(), first.replace('  ', ' '), encodeURIComponent(first),
    encodeURIComponent(first).replaceAll('%20', '+').replace('!', '%21'),
    encodeURIComponent(first).replace('%C3%BC', '%fc').replace('%3D', '='),
    new URLSearchParams({ q: first }).toString(), JSON.stringify(first),
    'Example  ü +!&amp;=&quot;']) {
    assert.equal(page.mask(variant), '[secret:first]');
    assert.equal(page.mask('https://example.com/?q=' + variant, true), 'https://example.com/[secret]');
  }
});

test('restore retries without returning page data while startup is pending', async () => {
  let tries = 0;
  const supervisor = new BrowserSupervisor({ callbackUrl: 'https://example.com/state', token: 'test',
    fetch: async (url, options) => {
      assert.equal(url, 'https://example.com/state/values');
      assert.equal(options.headers['X-Browser-Token'], 'test');
      return ++tries === 1 ? new Response('', { status: 503 }) :
        Response.json([{ name: 'first', text: 'sample value' }]);
    }
  });
  assert.equal(await supervisor.prepareText(), false);
  assert.deepEqual(await Promise.all([supervisor.prepareText(), supervisor.prepareText()]), [true, true]);
  assert.equal(supervisor.pageText.mask('sample value'), '[secret:first]');
  assert.equal(tries, 2);
});

test('startup can finish when the hub never responds', async () => {
  const supervisor = new BrowserSupervisor({ callbackUrl: 'https://example.com/state', token: 'test',
    fetch: () => new Promise(() => {}) });
  const timer = setTimeout(() => {}, 1000);
  try {
    assert.equal(await supervisor.prepareText(20), false);
    assert.equal(supervisor.textReady, false);
  } finally { clearTimeout(timer); }
});
