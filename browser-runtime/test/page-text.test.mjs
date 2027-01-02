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

test('characters nobody sees do not hide a value', () => {
  const site = 'https://example.com';
  const shown = ['sam\u00adple value', 's\u200ba\u200cm\u200dp\u200el\u200fe value', 'sample \u2060value\u2064', 'sam\ufeffple value', 'sam&#173;ple value', 'sam%C2%ADple+value'];
  const text = new PageText();
  text.remember('sample value', 'first', [site]);
  for (const one of shown) {
    assert.equal(text.contains(`before ${one} after`), true, JSON.stringify(one));
    assert.doesNotMatch(text.forOrigin(site)(`before ${one} after`), /ple/, JSON.stringify(one));
  }
  // Nothing else is changed.
  assert.equal(text.forOrigin(site)('an\u00adother text'), 'an\u00adother text');
  // A value with its own is not the value without them.
  const own = new PageText();
  own.remember('sam\u200dple value', 'own', [site]);
  assert.equal(own.contains('sam\u200dple value'), true);
  assert.equal(own.contains('sample value'), false);
  assert.equal(own.forOrigin(site)('a sam\u200dple value'), 'a [secret:own]');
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
