import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { BrowserSession } from '../../agent-runtime/browser/session.mjs';
import { takeCovered } from '../page-picture.mjs';
import { PageText } from '../page-text.mjs';
import { readPng } from '../png.mjs';
import { launchBrowser } from './launch-browser.mjs';

const lines = count => Array.from({ length: count }, (_, at) => `<p style="height:20px;line-height:20px;overflow:hidden;margin:0;color:hsl(${at * 7} 80% 40%)">line ${at}</p>`).join('');
const page = content => `<!doctype html><body style="margin:0;font:12px sans-serif">${content}`;

for (const scale of [1, 1.25, 1.5, 2]) {
  test(`real browser: the parts of a long page are together the whole page, scale ${scale}`, {
    skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 120_000,
  }, async t => {
    const cleanup = [];
    t.after(async () => { for (const step of cleanup.reverse()) await step(); });
    const endpoint = await launchBrowser(t, cleanup, undefined, ['--window-size=800,600', `--force-device-scale-factor=${scale}`]);
    // As in the product. Without it the scrollbar goes with the first picture and comes back at some time.
    const nothing = new PageText();
    const takePicture = (page, take, fullPage, clip) => takeCovered(nothing, page, take, fullPage, clip);
    const session = new BrowserSession({ start: async () => ({ cdpEndpoint: endpoint }), takePicture }, chromium);
    cleanup.push(() => session.drop());
    await session.start();
    const show = html => session.page.setContent(html);
    const shot = async (part, format) => {
      const { data, ...rest } = await session.screenshot(format, true, part);
      return { ...rest, image: data && rest.mimeType === 'image/png' ? await readPng(Buffer.from(data, 'base64')) : undefined };
    };

    await show(page('<div style="position:fixed;top:0;left:400px;width:80px;height:40px;background:#00f"></div>' + lines(300)));
    const scrolled = await session.page.evaluate(() => { scrollTo(0, 800); return scrollY; });
    const { image: whole, parts: none } = await shot();
    assert.equal(none, undefined, 'who does not ask for parts gets the whole page');
    const { parts } = await shot(1);
    // With the scrollbar. Chromium's window is not exactly 800 wide at every scale.
    const full = (await readPng(await session.page.screenshot())).width;
    assert.equal(parts, Math.ceil((6000 * scale - 100) / 1900));
    let end = 0;
    for (let part = 1; part <= parts; part++) {
      const { image, parts: now } = await shot(part);
      assert.equal(now, parts);
      assert.deepEqual([image.width, whole.width], [full, full]);
      assert.ok(image.height <= 2000, `${image.height}`);
      const start = part === 1 ? 0 : Math.floor(Math.floor(1900 / scale / 4) * 4 * (part - 1) * scale);
      assert.ok(part === 1 || end - start >= 90, `part ${part} begins ${end - start} pixels before the end of the one before`);
      for (let y = 0; y < image.height; y++) {
        const [line, expected] = [[image, y], [whole, start + y]].map(([{ width, size, data }, at]) => data.subarray(at * (width * size + 1) + 1).subarray(0, whole.width * whole.size));
        assert.ok(line.equals(expected), `part ${part}, line ${y}`);
      }
      end = start + image.height;
    }
    assert.equal(end, whole.height);
    assert.deepEqual(await shot(parts + 1), { part: parts + 1, parts, image: undefined });
    assert.equal((await shot(2, 'jpeg')).mimeType, 'image/jpeg');
    assert.equal(await session.page.evaluate(() => scrollY), scrolled, 'the person still sees the same place');

    // The number is the one of now.
    await show(page(lines(600)));
    assert.equal((await shot(1)).parts, Math.ceil((12000 * scale - 100) / 1900));

    await show(page(lines(25)));
    const short = await session.screenshot('png', true, 1);
    assert.deepEqual(short, await session.screenshot('png', true), 'a short page is as before');
    assert.deepEqual(await shot(2), { part: 2, parts: 1, image: undefined });
  });
}

for (const scale of [1, 1.1, 1.25, 1.5]) {
  test(`real browser: a value far down a long page is covered, scale ${scale}`, {
    skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 60_000,
  }, async t => {
    const cleanup = [];
    t.after(async () => { for (const step of cleanup.reverse()) await step(); });
    // An odd width, so that the scale cannot be calculated from it.
    const endpoint = await launchBrowser(t, cleanup, undefined, ['--window-size=801,600', `--force-device-scale-factor=${scale}`]);
    const pageText = new PageText();
    pageText.remember('synthetic Value 1', 'login', ['https://signin.example']);
    const takePicture = (page, take, fullPage, clip) => takeCovered(pageText, page, take, fullPage, clip);
    const session = new BrowserSession({ start: async () => ({ cdpEndpoint: endpoint }), takePicture }, chromium);
    cleanup.push(() => session.drop());
    await session.start();
    await session.page.setContent(page('<div style="height:40000px"></div><b style="background:#f00;color:#f00;font-size:30px">synthetic Value 1</b><div style="height:900px"></div>'));
    const count = async file => {
      const { width, height, size, data } = await readPng(file);
      const result = { red: 0, grey: 0 };
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const [r, g, b] = data.subarray(y * (width * size + 1) + 1 + x * size).subarray(0, 3);
        if (r - g > 8 && r - b > 8) result.red++;
        if (r === 128 && g === 128 && b === 128) result.grey++;
      }
      return result;
    };
    const clip = { x: 0, y: 39_800, width: 5000, height: 600 };
    assert.ok((await count(await session.page.screenshot({ fullPage: true, clip }))).red > 5000);
    const { parts } = await session.screenshot('png', true, 1);
    const sum = { red: 0, grey: 0 };
    for (let part = parts - 1; part <= parts; part++) {
      const { data } = await session.screenshot('png', true, part);
      for (const [kind, pixels] of Object.entries(await count(Buffer.from(data, 'base64')))) sum[kind] += pixels;
    }
    assert.equal(sum.red, 0);
    assert.ok(sum.grey > 5000, `${sum.grey}`);
  });
}

test('real browser: a page that gets shorter before its picture says how many parts are left', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 60_000,
}, async t => {
  const cleanup = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const endpoint = await launchBrowser(t, cleanup, undefined, ['--window-size=800,600']);
  const known = new PageText();
  let meanwhile;
  const session = new BrowserSession({
    start: async () => ({ cdpEndpoint: endpoint }),
    takePicture: async (page, take, fullPage, clip) => {
      await meanwhile();
      return takeCovered(known, page, take, fullPage, clip);
    }
  }, chromium);
  cleanup.push(() => session.drop());
  await session.start();
  for (const secret of [false, true]) {
    if (secret) known.remember('synthetic value', 'login', ['https://signin.example']);
    await session.page.setContent(page(lines(300)));
    meanwhile = () => session.page.setContent(page(lines(120)));
    assert.deepEqual(await session.screenshot('png', true, 3), { part: 3, parts: 2 });
    // Another failure keeps its own error.
    meanwhile = async () => { throw new Error('no picture'); };
    await assert.rejects(session.screenshot('png', true, 2), { message: 'no picture' });
  }
});

test('real browser: a part of a page that does not answer ends in a timeout', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 60_000,
}, async t => {
  const cleanup = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const endpoint = await launchBrowser(t, cleanup);
  const session = new BrowserSession({ start: async () => ({ cdpEndpoint: endpoint }) }, chromium);
  cleanup.push(() => session.drop());
  await session.start();
  await session.page.setContent(page(lines(300)));
  await session.page.evaluate(() => { setTimeout(() => { const end = Date.now() + 24_000; while (Date.now() < end); }, 20); });
  await new Promise(resolve => setTimeout(resolve, 200));
  const began = performance.now();
  await assert.rejects(session.screenshot('png', true, 1), { name: 'TimeoutError' });
  assert.ok(performance.now() - began < 22_000);
});

const red = async file => {
  const { width, height, size, data } = await readPng(file);
  let count = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const [r, g, b] = data.subarray(y * (width * size + 1) + 1 + x * size).subarray(0, 3);
    if (r - g > 8 && r - b > 8) count++;
  }
  return count;
};
const shown = page('<div style="height:300px"></div><b style="background:#f00;color:#f00;font-size:30px">synthetic Value 1</b><div style="height:900px"></div>');

test('real browser: a picture during which the scale changes is taken again or refused', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 60_000,
}, async t => {
  const cleanup = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const endpoint = await launchBrowser(t, cleanup, undefined, ['--window-size=800,600']);
  const browser = await chromium.connectOverCDP(endpoint);
  cleanup.push(() => browser.close());
  const tab = browser.contexts()[0].pages()[0];
  const pageText = new PageText();
  pageText.remember('synthetic Value 1', 'login', ['https://signin.example']);
  await tab.setContent(shown);
  const cdp = await tab.context().newCDPSession(tab);
  const scaleTo = deviceScaleFactor => cdp.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 600, deviceScaleFactor, mobile: false });
  // Not Playwright's picture, which sets the scale back.
  const capture = async () => Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
  let taken = 0;
  const picture = change => takeCovered(pageText, tab, async () => { await change(++taken); return capture(); });

  await scaleTo(1);
  assert.ok(await red(await capture()) > 5000, 'the value is there');
  // Back to 1, because Chromium does not scale the places for a scale set like this.
  assert.equal(await red(await picture(count => scaleTo(count === 1 ? 1.5 : 1))), 0);
  assert.equal(taken, 3, 'changed in the first and in the second');

  taken = 0;
  await assert.rejects(picture(count => scaleTo(1.5 + count / 4)), { message: 'browser_picture_unchecked' });
  assert.equal(taken, 3);
});

test('real browser: a zoomed page gets no picture', {
  skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 60_000,
}, async t => {
  const cleanup = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const endpoint = await launchBrowser(t, cleanup, undefined, ['--window-size=800,600']);
  const browser = await chromium.connectOverCDP(endpoint);
  cleanup.push(() => browser.close());
  const [context] = browser.contexts();
  const [tab] = context.pages();
  const settings = await context.newPage();
  // As with Ctrl and +. Another device scale is not the same: the page's own pixels stay those of the picture.
  const canZoom = await settings.goto('chrome://settings/appearance').then(() => settings.evaluate(() => !!globalThis.chrome?.settingsPrivate), () => false);
  if (!canZoom) return t.skip('The headless shell has no settings');
  await tab.bringToFront();
  const zoom = async factor => {
    await settings.evaluate(factor => new Promise(resolve => chrome.settingsPrivate.setDefaultZoom(factor, resolve)), factor);
    await tab.waitForFunction(factor => Math.abs(devicePixelRatio - factor) < 0.01, factor);
  };
  await context.route('https://**/*', route => route.fulfill({ contentType: 'text/html', body: shown }));
  await tab.goto('https://blank.example/');
  const pageText = new PageText();
  pageText.remember('synthetic Value 1', 'login', ['https://signin.example']);
  const clip = { x: 0, y: 200, width: 5000, height: 500 };
  const nothing = new PageText();
  const pictures = known => ({
    view: () => takeCovered(known, tab, () => tab.screenshot()),
    whole: () => takeCovered(known, tab, () => tab.screenshot({ fullPage: true }), true),
    part: () => takeCovered(known, tab, () => tab.screenshot({ fullPage: true, clip }), true, clip),
  });
  const pages = { 'a value': shown, 'a value in a frame': page('<iframe src="https://frame.example/" width=600 height=900></iframe>'), 'no value': page(lines(100)) };
  // Refused also without a value: a picture with a missing piece would look whole.
  for (const factor of [1.1, 1.5, 0.67]) {
    await zoom(factor);
    for (const [content, html] of Object.entries(pages)) {
      await tab.setContent(html);
      for (const [typed, known] of Object.entries({ 'a secret': pageText, nothing }))
        for (const [name, take] of Object.entries(pictures(known)))
          await assert.rejects(take(), { message: 'browser_picture_zoomed' }, `${name} of ${content} at ${factor}, ${typed} typed`);
    }
  }
  assert.equal(await tab.evaluate(() => document.adoptedStyleSheets.length), 0);
  // Set back, or zoomed, while the picture is taken.
  for (const [from, to] of [[1.5, 1], [1, 1.5]]) {
    await zoom(from);
    const meanwhile = async () => { const picture = await tab.screenshot(); await zoom(to); return picture; };
    await assert.rejects(takeCovered(nothing, tab, meanwhile), { message: 'browser_picture_zoomed' }, `from ${from} to ${to}`);
  }
  await zoom(1);
  await tab.setContent(shown);
  for (const [name, take] of Object.entries(pictures(pageText))) assert.equal(await red(await take()), 0, name);
  for (const [name, take] of Object.entries(pictures(nothing))) assert.ok(await red(await take()) > 5000, name);
});

for (const scale of [1, 1.25]) {
  test(`real browser: a value is covered where a style zooms, scale ${scale}`, {
    skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 120_000,
  }, async t => {
    const cleanup = [];
    t.after(async () => { for (const step of cleanup.reverse()) await step(); });
    const endpoint = await launchBrowser(t, cleanup, undefined, ['--site-per-process', '--window-size=801,700', `--force-device-scale-factor=${scale}`]);
    const browser = await chromium.connectOverCDP(endpoint);
    cleanup.push(() => browser.close());
    const [context] = browser.contexts();
    const [tab] = context.pages();
    const value = '<b style="background:#f00;color:#f00;font-size:30px">synthetic Value 1</b>';
    await context.route('https://**/*', route => route.fulfill({ contentType: 'text/html', body: page(route.request().url().includes('zoomed') ? `<div style="zoom:1.5">${value}</div>` : value) }));
    await tab.goto('https://blank.example/');
    const pageText = new PageText();
    pageText.remember('synthetic Value 1', 'login', ['https://signin.example']);
    const frame = address => `<iframe src="https://${address}" width=500 height=90 style="border:0"></iframe>`;
    const above = '<div style="height:300px"></div>';
    const below = '<div style="height:900px"></div>';
    const clip = { x: 0, y: 100, width: 5000, height: 900 };
    for (const [name, html] of Object.entries({
      page: `<style>html{zoom:1.5}</style>${above}${value}${below}`,
      element: `${above}<div style="zoom:0.67">${value}</div>${below}`,
      'frame of another site in an element': `${above}<div style="zoom:1.5">${frame('frame.example/')}</div>${below}`,
      'frame of the same site on a page': `<style>html{zoom:0.67}</style>${above}${frame('blank.example/')}${below}`,
      'inside a frame': `${above}${frame('frame.example/zoomed')}${below}`,
    })) {
      await tab.setContent(page(html));
      await tab.evaluate(() => scrollTo(0, 170));
      for (const [kind, options, part] of [['view', {}], ['whole', { fullPage: true }], ['part', { fullPage: true, clip }, clip]]) {
        const take = () => tab.screenshot(options);
        // A frame of another site is painted a little after it has loaded.
        for (let wait = 0; await red(await take()) < 2000; wait++) {
          assert.ok(wait < 100, `${name}, ${kind}: the value is not shown`);
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.equal(await red(await takeCovered(pageText, tab, take, !!options.fullPage, part)), 0, `${name}, ${kind}`);
      }
    }
  });
}
