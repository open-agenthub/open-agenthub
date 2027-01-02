import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { BrowserSession } from '../../agent-runtime/browser/session.mjs';
import { takeCovered } from '../page-picture.mjs';
import { PageText } from '../page-text.mjs';
import { launchBrowser } from './launch-browser.mjs';

const VALUE = 'synthetic Value 1';
const SITE = 'https://signin.example';
const OTHER = 'https://frame.example';

test('real browser: a picture covers a value the page shows as text', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 240_000,
}, async t => {
  const cleanup = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  // As in a desktop Chromium: a frame of another site has a process of its own.
  const endpoint = await launchBrowser(t, cleanup, undefined, ['--site-per-process']);
  const pageText = new PageText();
  let meanwhile = async () => {};
  let taken = 0;
  const session = new BrowserSession({
    start: async () => ({ cdpEndpoint: endpoint }),
    takePicture: (page, take, fullPage) => takeCovered(pageText, page, async () => { taken++; await meanwhile(taken); return take(); }, fullPage)
  }, chromium);
  cleanup.push(() => session.drop());
  await session.start();
  const page = session.page;
  await page.setViewportSize({ width: 800, height: 600 });
  let frame = '';
  await session.context.route('https://**/*', route => route.fulfill({ contentType: 'text/html',
    body: route.request().url().startsWith(OTHER) || route.request().url().endsWith('/frame') ? frame : '<p>start</p>' }));
  const reader = await session.context.newPage();

  const show = async (html, frameHtml = '') => {
    frame = frameHtml;
    taken = 0;
    meanwhile = async () => {};
    await page.goto(SITE);
    await page.evaluate(html => { document.documentElement.innerHTML = `<body style="margin:20px;font:16px monospace;background:#fff">${html}</body>`; }, html);
    for (const inner of page.frames().slice(1)) await inner.waitForLoadState();
  };
  // The share of pixels inside the rectangle that are the cover's grey, and the number of grey pixels in all.
  const grey = async ({ data }, rect = { x: 0, y: 0, width: 1, height: 1 }) => reader.evaluate(async ({ data, rect }) => {
    const picture = new Image();
    picture.src = 'data:image/png;base64,' + data;
    await picture.decode();
    const canvas = new OffscreenCanvas(picture.width, picture.height).getContext('2d');
    canvas.drawImage(picture, 0, 0);
    const count = (x, y, width, height) => {
      const { data } = canvas.getImageData(x, y, width, height);
      let grey = 0;
      for (let at = 0; at < data.length; at += 4) if (data[at] === 128 && data[at + 1] === 128 && data[at + 2] === 128) grey++;
      return grey;
    };
    const [x, y, width, height] = [Math.ceil(rect.x) + 1, Math.ceil(rect.y) + 1, Math.floor(rect.width) - 2, Math.floor(rect.height) - 2];
    return { share: width > 0 ? count(x, y, width, height) / (width * height) : 0, all: count(0, 0, picture.width, picture.height), height: picture.height };
  }, { data, rect });
  // Where the characters are, in the page's own coordinates.
  const place = (selector, from = 0, to) => page.locator(selector).first().evaluate((element, { from, to }) => {
    const range = document.createRange();
    const node = element.firstChild;
    range.setStart(node, from);
    range.setEnd(node, to ?? node.length);
    const { x, y, width, height } = range.getBoundingClientRect();
    return { x, y, width, height };
  }, { from, to });
  const isCovered = async (picture, rect, name = 'covered') => assert.equal((await grey(picture, rect)).share, 1, name);

  await show(`<p id="it">You entered ${VALUE}</p>`);
  const without = await session.screenshot();
  // Smoothed letters have a few pixels of this grey too.
  assert.ok((await grey(without)).all < 50, 'nothing typed yet: nothing is covered');
  assert.equal(taken, 1);
  pageText.remember(VALUE, 'login', [SITE]);

  for (const [name, html, selector] of [
    ['one element', `<p id="it">You entered ${VALUE}</p>`, '#it'],
    ['another case and folded spaces', '<p id="it">SYNTHETIC\n   value\n 1</p>', '#it'],
    ['transformed by the style sheet', `<p id="it" style="text-transform:uppercase">${VALUE}</p>`, '#it'],
    ['as in an address', `<p id="it">?q=${encodeURIComponent(VALUE)}</p>`, '#it'],
    ['the page styles every element', `<style>div{display:none!important;opacity:0!important}</style><p id="it">${VALUE}</p>`, '#it'],
    ['zoomed', `<style>html{zoom:1.5}</style><p id="it">${VALUE}</p>`, null],
    ['turned', `<style>body{transform:translate(60px,40px)}</style><p id="it">${VALUE}</p>`, '#it'],
    ['text of an SVG', `<svg width="400" height="60"><text id="it" x="10" y="40">${VALUE}</text></svg>`, null],
  ]) {
    await t.test(name, async () => {
      await show(html);
      const picture = await session.screenshot();
      if (selector) await isCovered(picture, await place(selector), name);
      else assert.ok((await grey(picture)).all > 1000, name);
      assert.equal(await page.evaluate(() => document.querySelectorAll('[popover]').length), 0, 'the cover is gone again');
    });
  }

  await t.test('split over elements, and every time it is there', async () => {
    await show(`<p><b id="a">synthetic</b> <i id="b">Val</i><span id="c">ue 1</span></p><p id="d">${VALUE} and ${VALUE}</p>`);
    const picture = await session.screenshot();
    for (const part of ['#a', '#b', '#c', '#d']) await isCovered(picture, await place(part), part);
  });

  await t.test('one box per letter', async () => {
    await show([...VALUE.replaceAll(' ', '')].map((letter, index) => `<div class="letter" id="l${index}" style="display:inline-block;width:20px">${letter}</div>`).join('\n'));
    const picture = await session.screenshot();
    for (const index of [0, 7, 14]) await isCovered(picture, await place(`#l${index}`), `letter ${index}`);
  });

  await t.test('fields, a button and a list', async () => {
    await show(`<input id="field" value="${VALUE}" style="width:300px"><br><input type="button" id="button" value="${VALUE}"><br>
      <textarea id="area">${VALUE}</textarea><br><select id="list"><option>${VALUE}</option></select><br><input id="hint" placeholder="${VALUE}">`);
    const picture = await session.screenshot();
    for (const part of ['#field', '#button', '#area', '#list', '#hint']) await isCovered(picture, await page.locator(part).boundingBox(), part);
  });

  await t.test('generated content', async () => {
    await show(`<style>#it::before{content:"${VALUE}"}</style><p id="it">x</p>`);
    await isCovered(await session.screenshot(), await page.locator('#it').boundingBox());
  });

  await t.test('open and closed shadow roots', async () => {
    for (const mode of ['open', 'closed']) {
      await show('<div id="host"></div>');
      await page.evaluate(({ mode, value }) => { document.querySelector('#host').attachShadow({ mode }).innerHTML = `<p>${value}</p>`; }, { mode, value: VALUE });
      const { x, y, height } = await page.locator('#host').boundingBox();
      await isCovered(await session.screenshot(), { x, y, width: 100, height }, mode);
    }
  });

  await t.test('above an open dialog of the page', async () => {
    await show(`<dialog id="dialog"><p id="it">${VALUE}</p></dialog>`);
    await page.evaluate(() => document.querySelector('#dialog').showModal());
    await isCovered(await session.screenshot(), await place('#it'));
  });

  await t.test('only the lines in a long paragraph', async () => {
    const words = 'word '.repeat(400);
    await show(`<p id="it">${words}${VALUE} ${words}</p>`);
    const picture = await session.screenshot();
    await isCovered(picture, await place('#it', words.length, words.length + VALUE.length));
    const { all } = await grey(picture);
    assert.ok(all < 800 * 60, `${all} grey pixels`);
  });

  for (const [name, address] of [['the same site', `${SITE}/frame`], ['another site', OTHER]]) {
    await t.test(`a frame of ${name}`, async () => {
      await show(`<iframe id="frame" src="${address}" style="margin:30px;border:5px solid;width:400px;height:100px"></iframe>`,
        `<body style="margin:0;font:16px monospace"><p id="it" style="margin:10px">${VALUE}</p>`);
      const { x, y } = await page.locator('#frame').boundingBox();
      await isCovered(await session.screenshot(), { x: x + 15, y: y + 15, width: 150, height: 15 }, name);
    });
  }

  await t.test('the whole page, scrolled', async () => {
    await show(`<div style="height:1500px"></div><p id="it">${VALUE}</p><div style="height:900px"></div>`);
    await page.evaluate(() => scrollTo(0, 700));
    const inView = await session.screenshot();
    await page.evaluate(() => scrollTo(0, 1200));
    await isCovered(await session.screenshot(), await place('#it'));
    const whole = await session.screenshot('png', true);
    const rect = await place('#it');
    const result = await grey(whole, { ...rect, y: rect.y + await page.evaluate(() => scrollY) });
    assert.ok(result.height > 2400);
    assert.equal(result.share, 1);
    // Without the scrollbar there is room for more words in a line.
    const words = 'word '.repeat(1000);
    await show(`<p id="it">${words}${VALUE} ${words}</p>`);
    // Chromium leaves the scrollbar hidden after a picture of the whole page, until the size changes.
    await page.setViewportSize({ width: 800, height: 601 });
    await page.setViewportSize({ width: 800, height: 600 });
    await page.waitForFunction(() => innerWidth > document.documentElement.clientWidth);
    assert.ok((await grey(await session.screenshot('png', true))).all > 1000);
    assert.ok((await grey(inView)).all < 50);
  });

  await t.test('a page without the value stays as it is', async () => {
    await show('<p>synthetic value 2</p><p>1</p><input value="something">');
    const expected = (await page.screenshot()).toString('base64');
    assert.equal((await session.screenshot()).data, expected);
  });

  await t.test('a page that changes during the picture', async () => {
    await show('<p id="it">nothing yet</p>');
    meanwhile = async count => { if (count === 1) await page.evaluate(value => { document.querySelector('#it').textContent = value; }, VALUE); };
    await isCovered(await session.screenshot(), await place('#it'));
    assert.equal(taken, 2);

    await show(`<p id="it">${VALUE}</p>`);
    meanwhile = async count => page.evaluate(count => { document.querySelector('#it').style.marginTop = count * 90 + 'px'; }, count);
    await assert.rejects(session.screenshot(), { message: 'browser_picture_unchecked' });
    assert.equal(taken, 3);
    assert.equal(await page.evaluate(() => document.querySelectorAll('[popover]').length), 0);
  });

  await t.test('a picture that fails keeps its own error and is not tried again', async () => {
    await show(`<p id="it">${VALUE}</p>`);
    meanwhile = async () => { throw new Error('no picture'); };
    await assert.rejects(session.screenshot(), { message: 'no picture' });
    assert.equal(taken, 1);
    assert.equal(await page.evaluate(() => document.querySelectorAll('[popover]').length), 0);
  });

  await t.test('a page that repeats the value without end is refused, and says nothing else', async () => {
    await show(`<p>${`${VALUE} `.repeat(300)}</p>`);
    await assert.rejects(session.screenshot(), error => error.message === 'browser_picture_unchecked' && !error.cause);
    assert.equal(taken, 0);
  });

  await t.test('the page never gets the value', async () => {
    await show('<p id="it">a page that listens</p>');
    await page.evaluate(() => {
      globalThis.heard = [];
      for (const [type, names] of [[String, ['includes', 'indexOf', 'toLowerCase', 'replace', 'slice']], [Array, ['push', 'map', 'every']]])
        for (const name of names) {
          const original = type.prototype[name];
          type.prototype[name] = function (...args) { globalThis.heard[globalThis.heard.length] = `${this} ${args}`; return original.apply(this, args); };
        }
    });
    await session.screenshot();
    assert.equal(await page.evaluate(value => JSON.stringify(globalThis.heard).toLowerCase().includes(value), VALUE.toLowerCase()), false);
  });

  await t.test('the time it takes', async () => {
    await show(Array.from({ length: 10_000 }, (_, index) => `<div>row ${index} <span>some text</span></div>`).join('') + `<p>${VALUE}</p>`);
    const measure = async run => { const times = []; for (let i = 0; i < 5; i++) { const start = performance.now(); await run(); times.push(performance.now() - start); } return Math.round(times.sort((a, b) => a - b)[2]); };
    const plain = await measure(() => page.screenshot());
    const covered = await measure(() => session.screenshot());
    t.diagnostic(`20000 elements: ${plain} ms, with the search ${covered} ms`);
  });
});
