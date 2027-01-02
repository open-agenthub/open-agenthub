import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { BrowserSession } from '../../agent-runtime/browser/session.mjs';
import { takeCovered } from '../page-picture.mjs';
import { PageText } from '../page-text.mjs';
import { readPng } from '../png.mjs';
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
    takePicture: (page, take, fullPage, clip) => takeCovered(pageText, page, async type => { taken++; await meanwhile(taken); return take(type); }, fullPage, clip)
  }, chromium);
  cleanup.push(() => session.drop());
  await session.start();
  const page = session.page;
  await page.setViewportSize({ width: 800, height: 600 });
  let frame = '';
  await session.context.route('https://**/*', route => {
    const { origin, pathname } = new URL(route.request().url());
    return route.fulfill({ contentType: 'text/html', body: origin === OTHER || pathname === '/frame' ? frame : '<p>start</p>' });
  });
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
  // Byte for byte as without this whole matter. Only a page with a scrollbar is different, and only as a whole (#1183).
  for (const format of ['png', 'jpeg']) for (const fullPage of [false, true]) {
    const { data, mimeType } = await session.screenshot(format, fullPage);
    assert.equal(mimeType, `image/${format}`);
    assert.equal(data, (await page.screenshot({ type: format, fullPage })).toString('base64'));
  }
  pageText.remember(VALUE, 'login', [SITE]);

  for (const [name, html, selector] of [
    ['one element', `<p id="it">You entered ${VALUE}</p>`, '#it'],
    ['another case and folded spaces', '<p id="it">SYNTHETIC\n   value\n 1</p>', '#it'],
    ['transformed by the style sheet', `<p id="it" style="text-transform:uppercase">${VALUE}</p>`, '#it'],
    ['as in an address', `<p id="it">?q=${encodeURIComponent(VALUE)}</p>`, '#it'],
    ['the page styles every element', `<style>div{display:none!important;opacity:0!important}</style><p id="it">${VALUE}</p>`, '#it'],
    ['zoomed', `<style>html{zoom:1.5}</style><p id="it">${VALUE}</p>`, null],
    ['from right to left', `<p id="it" dir="rtl">${VALUE}</p><style>html{direction:rtl}</style>`, '#it'],
    ['turned', `<style>body{transform:translate(60px,40px)}</style><p id="it">${VALUE}</p>`, '#it'],
    ['text of an SVG', `<svg width="400" height="60"><text id="it" x="10" y="40">${VALUE}</text></svg>`, null],
  ]) {
    await t.test(name, async () => {
      await show(html);
      const picture = await session.screenshot();
      if (selector) await isCovered(picture, await place(selector), name);
      else assert.ok((await grey(picture)).all > 1000, name);
      assert.equal(await page.evaluate(() => document.adoptedStyleSheets.length), 0, 'the scrollbar is back');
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

  await t.test('a value that a frame does not show hides nothing around it', async () => {
    await show(`<iframe src="${OTHER}" style="width:400px;height:100px"></iframe><p>${'words '.repeat(300)}</p>`, `<div style="height:200px"></div><p>${VALUE}</p>`);
    // Smoothed letters have a few pixels of the same grey, so it is compared with the page as it is.
    const plain = await grey({ data: (await page.screenshot()).toString('base64') });
    assert.equal((await grey(await session.screenshot())).all, plain.all);
  });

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
    // Without the scrollbar more of these fit in a line, so the value is elsewhere.
    await show(`<style>i{display:inline-block;width:10px;height:10px}</style>${'<i></i>'.repeat(6000)}<span id="it">${VALUE}</span>${'<i></i>'.repeat(6000)}`);
    // Chromium leaves the scrollbar hidden after a picture of the whole page, until the size changes.
    await page.setViewportSize({ width: 800, height: 601 });
    await page.setViewportSize({ width: 800, height: 600 });
    await page.waitForFunction(() => innerWidth > document.documentElement.clientWidth);
    const before = await place('#it');
    let during;
    meanwhile = async () => { during = await place('#it'); };
    const wrapped = await session.screenshot('png', true);
    assert.notDeepEqual(during, before);
    await isCovered(wrapped, during);
    assert.equal(taken, 1);
    assert.deepEqual(await place('#it'), before, 'the scrollbar is back');
    assert.ok((await grey(inView)).all < 50);
  });

  await t.test('a page without the value stays as it is', async () => {
    await show('<p>synthetic value 2</p><p>1</p><input value="something">');
    const expected = await readPng(await page.screenshot());
    assert.ok((await readPng(Buffer.from((await session.screenshot()).data, 'base64'))).data.equals(expected.data));
  });

  await t.test('a page that changes during the picture', async () => {
    for (const change of ['the value appears', 'it moves']) {
      await show(change === 'it moves' ? `<p id="it">${VALUE}</p>` : '<p id="it">nothing yet</p>');
      meanwhile = async () => page.evaluate(value => {
        document.querySelector('#it').textContent = value;
        document.querySelector('#it').style.marginTop = '90px';
      }, VALUE);
      await assert.rejects(session.screenshot(), { message: 'browser_picture_unchecked' }, change);
      assert.equal(taken, 1, 'a second try would tell the page that something was found');
      assert.equal(await page.evaluate(() => document.adoptedStyleSheets.length), 0);
    }
    // A frame that comes meanwhile was never searched, whatever is in it.
    await show('<p id="it">a page</p>', `<p>${VALUE}</p>`);
    meanwhile = async count => { if (count === 1) await page.evaluate(src => { const frame = document.createElement('iframe'); frame.src = src; document.body.append(frame); return new Promise(resolve => { frame.onload = resolve; }); }, OTHER); };
    assert.ok((await grey(await session.screenshot())).all > 1000);
    assert.equal(taken, 2);
  });

  await t.test('a page cannot tell whether one of its guesses is a value', async () => {
    // What a page could watch, in a frame of another site. The list has a value, or one that differs by a letter.
    const watch = guess => `<!doctype html><body style="margin:0;font:16px monospace"><div id="list"><p>first guess</p><p id="guess">${guess}</p><p>last guess</p></div>
      <div style="position:absolute;left:0;top:0;width:10px;height:10px;overflow:clip"><p style="position:absolute;left:440px;top:300px;white-space:nowrap">${guess}</p></div>
      <div style="height:900px"></div><script>
      const seen = globalThis.seen = [];
      const list = document.querySelector('#list');
      const look = host => {
        const places = [...document.querySelectorAll('p')].map(p => { const r = p.getBoundingClientRect(); return document.elementsFromPoint(r.x + 5, r.y + 5).map(e => e.tagName).join(); });
        const sizes = host && [host.scrollWidth, host.scrollHeight, host.clientWidth, host.offsetWidth, JSON.stringify(host.getBoundingClientRect()), host.getClientRects().length];
        const style = host?.isConnected && [...getComputedStyle(host)].map(name => getComputedStyle(host).getPropertyValue(name)).join(';');
        return JSON.stringify([places, sizes, style, host?.outerHTML, host?.shadowRoot, document.documentElement.scrollWidth, document.documentElement.scrollHeight, document.activeElement.tagName, document.getSelection().rangeCount]);
      };
      new MutationObserver(records => { for (const { type, attributeName, addedNodes, removedNodes, target } of records) {
        seen.push(['change', type, attributeName, target.tagName, addedNodes.length, removedNodes.length, look(addedNodes[0] ?? removedNodes[0])].join(' '));
      } }).observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
      for (const type of ['beforetoggle', 'toggle', 'focus', 'blur', 'scroll', 'resize', 'selectionchange', 'slotchange', 'animationstart', 'transitionstart'])
        addEventListener(type, event => seen.push(['event', type, event.oldState, event.newState, event.target.tagName].join(' ')), true);
      const observer = new IntersectionObserver(entries => { for (const entry of entries) seen.push('visible ' + entry.target.textContent.length + entry.isVisible); }, { trackVisibility: true, delay: 100, threshold: [0, 1] });
      for (const p of document.querySelectorAll('p')) observer.observe(p);
      new ResizeObserver(() => seen.push('resize')).observe(document.documentElement);
      new PerformanceObserver(all => { for (const entry of all.getEntries()) seen.push('performance ' + entry.entryType); }).observe({ type: 'layout-shift', buffered: false });
      </script>`;
    const different = VALUE.replace('1', '2');
    const seen = async (guess, fullPage) => {
      await show(`<p id="it">the page</p><iframe id="frame" src="${OTHER}" style="width:500px;height:300px"></iframe>`, watch(guess));
      const frame = page.frames()[1];
      await new Promise(resolve => setTimeout(resolve, 600));
      await frame.evaluate(() => { globalThis.seen.length = 0; });
      // Long enough for the observers with a delay.
      meanwhile = () => new Promise(resolve => setTimeout(resolve, 400));
      const picture = await session.screenshot('png', fullPage);
      await new Promise(resolve => setTimeout(resolve, 400));
      return { records: await frame.evaluate(() => globalThis.seen), grey: (await grey(picture)).all };
    };
    for (const fullPage of [false, true]) {
      const wrong = await seen(different, fullPage);
      const right = await seen(VALUE, fullPage);
      assert.ok(right.grey > 1000 && wrong.grey < 50, 'the two differ in the picture');
      assert.deepEqual([right.records, wrong.records], [[], []], 'nothing is drawn in the page');
    }
    // Refusing must look the same, too.
    const many = text => `${text} `.repeat(300);
    await assert.rejects(seen(many(VALUE), false), { message: 'browser_picture_unchecked' });
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.deepEqual(await page.frames()[1].evaluate(() => globalThis.seen), []);
  });

  await t.test('a picture that fails keeps its own error and is not tried again', async () => {
    await show(`<p id="it">${VALUE}</p>`);
    meanwhile = async () => { throw new Error('no picture'); };
    await assert.rejects(session.screenshot('png', true), { message: 'no picture' });
    assert.equal(taken, 1);
    assert.equal(await page.evaluate(() => document.adoptedStyleSheets.length), 0);
  });

  await t.test('many pictures of an open page leave one world in each document', async () => {
    const worlds = async target => {
      const cdp = await session.context.newCDPSession(target);
      const names = [];
      cdp.on('Runtime.executionContextCreated', ({ context }) => names.push(context.name));
      await cdp.send('Runtime.enable');
      await cdp.detach();
      return names.filter(name => name.startsWith('agenthub-picture')).length;
    };
    for (const round of ['first', 'after a navigation']) {
      await show(`<p id="it">${VALUE}</p><iframe src="${SITE}/frame"></iframe><iframe src="${OTHER}"></iframe>`, '<p>in a frame</p>');
      for (let count = 0; count < 30; count++) await session.screenshot('png', count % 2 === 0);
      assert.equal(await worlds(page), 1, `${round}: for the scale and the scrollbar`);
      assert.equal(await worlds(page.frames().find(item => new URL(item.url()).origin === OTHER)), 0, `${round}: the frame of another site`);
    }
  });

  await t.test('a page that copies a part of an SVG without end is refused soon', async () => {
    await show(`<svg><g id="it"><desc>${'word '.repeat(20_000)}</desc><rect width="9" height="9"/></g>${'<use href="#it"/>'.repeat(200)}</svg>`);
    const began = performance.now();
    await assert.rejects(session.screenshot(), { message: 'browser_picture_unchecked' });
    assert.ok(performance.now() - began < 3000);
  });

  await t.test('a page that does not answer ends in a timeout, and nothing stays in it', async () => {
    // Later, so that the call which starts it ends first.
    const busy = () => { setTimeout(() => { const end = Date.now() + 1500; while (Date.now() < end); }, 20); };
    const stop = { 'busy page': ['page', busy], 'busy frame': ['frame', busy], dialog: ['page', () => { setTimeout(() => alert('synthetic'), 20); }] };
    const dialogs = [];
    const keep = dialog => dialogs.push(dialog);
    page.on('dialog', keep);
    for (const [name, [where, action]] of Object.entries(stop)) {
      // The frame is in view: Chromium delays the timers of one that is not.
      await show(`<iframe src="${OTHER}"></iframe><div style="height:3000px">${VALUE}</div>`, '<p>in a frame</p>');
      const target = where === 'page' ? page : page.frames()[1];
      // Not the empty document that a frame has before its own.
      await page.frames()[1].waitForSelector('p');
      await target.evaluate(action);
      await new Promise(resolve => setTimeout(resolve, 200));
      const began = performance.now();
      await assert.rejects(takeCovered(pageText, page, type => page.screenshot({ type, fullPage: true }), true, undefined, 500), { name: 'TimeoutError' }, name);
      assert.ok(performance.now() - began < 1200, name);
      for (const dialog of dialogs.splice(0)) await dialog.accept();
      await target.evaluate(() => 'answers again');
      await new Promise(resolve => setTimeout(resolve, 1000));
      assert.equal(await page.evaluate(() => document.adoptedStyleSheets.length), 0, name);
      await session.screenshot('png', true);
    }
    page.off('dialog', keep);
  });

  await t.test('the next picture keeps the style when one that ended in a timeout cleans up', async () => {
    await show(`<div style="height:3000px">${'word '.repeat(700)}<b id="it">${VALUE}</b></div>`);
    const styles = () => page.evaluate(() => document.adoptedStyleSheets.length);
    const shot = type => page.screenshot({ type, fullPage: true });
    // Its picture takes longer than its limit, so its style goes only while the next picture is taken.
    const slow = async type => { await new Promise(resolve => setTimeout(resolve, 900)); return shot(type); };
    await assert.rejects(takeCovered(pageText, page, slow, true, undefined, 400), { name: 'TimeoutError' });
    const seen = [];
    let where;
    const picture = await takeCovered(pageText, page, async type => {
      seen.push(await styles());
      for (let wait = 0; wait < 100 && await styles() > 1; wait++) await new Promise(resolve => setTimeout(resolve, 50));
      seen.push(await styles());
      // Now, because the text can wrap elsewhere once the scrollbar is back.
      where = await place('#it');
      return shot(type);
    }, true);
    assert.deepEqual(seen, [2, 1], 'one of two styles is gone, before the picture');
    await isCovered({ data: picture.toString('base64') }, where);
    assert.equal(await styles(), 0);
  });

  await t.test('two pictures at the same time', async () => {
    await show(`<p id="it">${VALUE}</p>`);
    meanwhile = count => new Promise(resolve => setTimeout(resolve, count * 150));
    for (const picture of await Promise.all([session.screenshot('png', true), session.screenshot('png', true)])) await isCovered(picture, await place('#it'));
    assert.equal(await page.evaluate(() => document.adoptedStyleSheets.length), 0);
  });

  await t.test('a JPEG is a PNG once a value has to be covered', async () => {
    await show(`<p id="it">${VALUE}</p>`);
    const picture = await session.screenshot('jpeg');
    assert.equal(picture.mimeType, 'image/png');
    await isCovered(picture, await place('#it'));
  });

  await t.test('a page that repeats the value without end is refused, and says nothing else', async () => {
    await show(`<p>${`${VALUE} `.repeat(300)}</p>`);
    await assert.rejects(session.screenshot(), error => error.message === 'browser_picture_unchecked' && !error.cause);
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
    // 10 million letters: refused or done, but not for long.
    await page.evaluate(() => { document.body.innerHTML = '<p>' + 'some words '.repeat(900_000) + '</p>'; });
    const start = performance.now();
    const answer = await session.screenshot().then(() => 'a picture', error => error.message);
    t.diagnostic(`10 million letters: ${answer} after ${Math.round(performance.now() - start)} ms`);
  });
});
