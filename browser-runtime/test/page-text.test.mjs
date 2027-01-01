import test from 'node:test';
import assert from 'node:assert/strict';
import { PageText } from '../page-text.mjs';
import { BrowserSupervisor } from '../supervisor.mjs';

test('page text retains earlier entries and covers common presentation formats', () => {
  const page = new PageText();
  const sites = ['https://example.com'];
  const mask = (...args) => page.forOrigin(sites[0])(...args);
  const first = 'Example  ü +!&="';
  assert.equal(mask(first), first);
  page.remember(first, 'first', sites);
  page.remember('second value', 'second', sites);
  assert.equal(page.forOrigin('https://other.example.com')(first), first);
  assert.equal(mask('123' + first, false, 6), '123[se');
  assert.equal(mask('x'.repeat(1000) + encodeURIComponent(first), false, 6), 'xxxxxx');
  assert.equal(mask('Welcome ' + first), 'Welcome [secret:first]');
  assert.equal(mask('another second value'), 'another [secret:second]');
  for (const variant of [first.toUpperCase(), first.replace('  ', ' '), encodeURIComponent(first),
    encodeURIComponent(first).replaceAll('%20', '+').replaceAll('!', '%21'),
    encodeURIComponent(first).replaceAll('%C3%BC', '%fc').replaceAll('%3D', '='),
    new URLSearchParams({ q: first }).toString(), JSON.stringify(first),
    'Example  ü +!&amp;=&quot;']) {
    assert.equal(mask(variant), '[secret:first]');
    assert.equal(mask('https://example.com/?q=' + variant, true), 'https://example.com/[secret]');
  }
});

test('restore retries without returning page data while startup is pending', async () => {
  let tries = 0;
  const supervisor = new BrowserSupervisor({ callbackUrl: 'https://example.com/state', token: 'test',
    fetch: async (url, options) => {
      assert.equal(url, 'https://example.com/state/values');
      assert.equal(options.headers['X-Browser-Token'], 'test');
      return ++tries === 1 ? new Response('', { status: 503 }) :
        Response.json({ restricted: true, entries: [{ name: 'first', text: 'sample value', sites: ['https://example.com'] }] });
    }
  });
  assert.equal(await supervisor.prepareText(), false);
  assert.deepEqual(await Promise.all([supervisor.prepareText(), supervisor.prepareText()]), [true, true]);
  assert.equal(supervisor.pageText.forOrigin('https://example.com')('sample value'), '[secret:first]');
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
