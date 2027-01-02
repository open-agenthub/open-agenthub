import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { takeCovered } from '../page-picture.mjs';
import { PageText } from '../page-text.mjs';
import { launchBrowser } from './launch-browser.mjs';

const VALUE = 'synthetic Value 1';
const red = (style = '') => `<b style="background:#f00;color:#f00;${style}">${VALUE}</b>`;
const RED = 'color:#f00;background:#f00;font:bold 30px sans-serif';
const SVG = 'fill="#f00" font-size=30 font-weight=bold';
const body = content => `<!doctype html><body style="margin:20px;background:#fff">${content}`;
const space = height => `<div style="height:${height}px"></div>`;
const frame = (src, style, width = 400, height = 200) => `<iframe src="${src}" style="border:5px solid;${style}" width=${width} height=${height}></iframe>`;
const FRAME = 'https://frame.example/';
const INNER = 'https://inner.example/';
const scrolledFrame = [body(space(100) + red() + space(500)), () => scrollTo(0, 60)];

// Text beside the value is blue: where a system smooths letters with subpixels, black ones have reddish edges.
// The page, what to do in it, the frame, what to do there, the frame in the frame, and how many pixels may be grey.
const layouts = {
  plain: [body(red())],
  scrolled: [body(space(900) + red() + space(900)), () => scrollTo(0, 700)],
  'scrolled sideways': [body(`<div style="width:2000px;padding-left:900px">${red()}</div>`), () => scrollTo(500, 0)],
  'a zoomed page': [`<style>html{zoom:1.5}</style>${body(red())}`],
  'a zoomed part': [body(`<div style="zoom:1.7">${red()}</div>`)],
  scaled: [body(`<div style="transform:scale(1.3);transform-origin:0 0">${red()}</div>`)],
  turned: [body(`<div style="transform:rotate(20deg);margin:100px;width:200px">${red()}</div>`)],
  'a scrolled box': [body(`<div id="box" style="height:200px;overflow:auto">${space(300)}${red()}${space(300)}</div>`), () => document.querySelector('#box').scrollTo(0, 250)],
  'from right to left': [`<html dir="rtl">${body(red())}`],
  fixed: [body(red('position:fixed;bottom:10px;left:30px') + space(1500))],
  'below an element as high as the view': [body(`<div style="height:100vh"></div>${red()}${space(900)}`), () => scrollTo(0, 300)],
  sticky: [body(`<div style="position:sticky;top:5px">${red()}</div>${space(1500)}`), () => scrollTo(0, 300)],
  'wider than its element': [body(`<div style="width:40px;white-space:nowrap">${red()}</div>`)],
  'text wider than its element': [body('<div style="width:40px;white-space:nowrap;color:#f00;font:bold 40px sans-serif">' + VALUE + '</div>')],
  'the label of an option in a closed list': [body(`<select style="${RED};border:0"><option label="${VALUE}">1</select>`)],
  'the label of an option in an open list': [body(`<select size=3><option label="${VALUE}" style="${RED}">1<option style="color:#00f">2</select>`)],
  'the label of a group in an open list': [body(`<select size=3><optgroup label="${VALUE}" style="${RED}"><option style="color:#00f;background:#fff">1</optgroup></select>`)],
  'characters nobody sees': [body(red().replace(VALUE, 'syn&shy;thetic&#8288; &#8203;Va&#65279;lu&zwnj;e 1'))],
  'shifted text in an SVG': [body(`${space(90)}<svg width=700 height=250 viewBox="0 0 560 200" ${SVG}><g transform="translate(70 50) scale(1.1)"><text x=10 y=40>${VALUE}</text></g></svg>`)],
  'text in a scrolled SVG, zoomed': [body(`<div style="zoom:1.3">${space(300)}<svg width=500 height=150 ${SVG}><text x=10 y=40>synthetic <tspan x=30 dy=50>Value 1</tspan></text></svg>${space(900)}</div>`), () => scrollTo(0, 250)],
  'one of many texts in a large SVG': [body(`<svg width=700 height=500 ${SVG}><text fill="#00f">${'<tspan x=10 dy=40>some words</tspan>'.repeat(5)}<tspan x=10 dy=40 fill="#f00">${VALUE}</tspan>${'<tspan x=10 dy=40>some words</tspan>'.repeat(5)}</text></svg>`)],
  'text on a path in a large SVG': [body(`<svg width=700 height=400 ${SVG}><path id="way" d="M30 300 Q200 20 400 300" fill="none"/><text><textPath href="#way">${VALUE}</textPath></text></svg>`), null, null, null, null, 120_000],
  'single letters in a large SVG': [body(`<svg width=700 height=450 ${SVG}><text x="${[...VALUE].map((_, at) => 10 + at * 35).join(' ')}" y="${[...VALUE].map((_, at) => 30 + at * 20).join(' ')}" rotate="40">${VALUE}</text></svg>`), null, null, null, null, 300_000],
  // Round corners: with some fonts the tips of pointed ones are outside the place that Chromium gives (docs/design/browser-secrets.md).
  'text with a thick edge in an SVG': [body(`<svg width=700 height=250 ${SVG}><text x=30 y=90 stroke="#f00" stroke-width=20 stroke-linejoin=round>${VALUE}</text></svg>`), null, null, null, null, 50_000],
  'turned letters in an SVG': [body(`<svg width=700 height=250 ${SVG}><text x=30 y=90 rotate=30>${VALUE}</text></svg>`)],
  'text from top to bottom in an SVG': [body(`<svg width=700 height=400 ${SVG}><text x=100 y=20 style="writing-mode:vertical-rl">${VALUE}</text></svg>`)],
  'a copy in an SVG': [body(`<svg width=700 height=250 fill="#f00" font-size=30 font-weight=bold><text id="it" x=10 y=40>${VALUE}</text><use href="#it" x=200 y=150 /></svg>`)],
  'a copy of a copy, from a part that is not shown': [body(`<svg style="display:none"><text id="it" x=10 y=40>synthetic <tspan>Value 1</tspan></text><symbol id="sign"><use href="#it"/></symbol></svg>
    <svg width=700 height=250 fill="#f00" font-size=30 font-weight=bold><use xlink:href="#sign" y=90 /></svg>`)],
  'lines in a large element': [body(`<div style="transform:scale(1.1);transform-origin:0 0;color:#00f">${'word '.repeat(150)}${red()}${' word'.repeat(700)}</div>`)],
  'a frame of the same site': [body(frame('/frame', 'margin:30px;padding:9px')), null, ...scrolledFrame],
  'a frame of another site': [body(space(800) + frame(FRAME, 'margin:30px;padding:9px') + space(900)), () => scrollTo(0, 750), ...scrolledFrame],
  'a scaled frame': [body(frame(FRAME, 'transform:scale(.7);transform-origin:0 0')), null, body(red())],
  'a turned frame': [body(frame(FRAME, 'transform:rotate(15deg);margin:80px')), null, body(red())],
  'a scaled frame of the same site': [body(frame('/frame', 'transform:scale(.7);transform-origin:0 0')), null, body(red())],
  'a frame in a zoomed part': [body(`<div style="zoom:1.5">${frame(FRAME, '')}</div>`), null, body(red())],
  'a frame of the same site in a zoomed part': [body(`<div style="zoom:1.5">${frame('/frame', '')}</div>`), null, body(red())],
  'a frame in a frame': [body(frame(FRAME, 'margin:20px', 500, 350)), null, body(frame(INNER, 'margin:11px')), null, body(red())],
  'a frame of the same site in a frame': [body(frame(FRAME, 'margin:20px', 500, 350)), null, body(frame(`${FRAME}inner`, 'margin:11px')), null, body(red())],
  'a frame that is not shown': [body(`<div style="display:none">${frame(FRAME, '')}</div>${red()}`), null, body(red())]
};

for (const scale of [1, 1.5, 2]) {
  test(`real browser: no part of a value is left in a picture of any layout, scale ${scale}`, {
    skip: !process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, timeout: 240_000,
  }, async t => {
    const cleanup = [];
    t.after(async () => { for (const step of cleanup.reverse()) await step(); });
    const endpoint = await launchBrowser(t, cleanup, undefined, ['--site-per-process', '--window-size=800,600', `--force-device-scale-factor=${scale}`]);
    const browser = await chromium.connectOverCDP(endpoint);
    cleanup.push(() => browser.close());
    const [context] = browser.contexts();
    let layout;
    await context.route('https://**/*', route => {
      const { href } = new URL(route.request().url());
      route.fulfill({ contentType: 'text/html', body: layout[href.startsWith(INNER) || href.endsWith('/inner') ? 4 : href.startsWith(FRAME) || href.endsWith('/frame') ? 2 : 0] });
    });
    const [page] = context.pages();
    const reader = await context.newPage();
    await page.bringToFront();
    const count = picture => reader.evaluate(async data => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + data;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d');
      canvas.drawImage(image, 0, 0);
      const { data: pixels } = canvas.getImageData(0, 0, image.width, image.height);
      const result = { red: 0, grey: 0 };
      for (let at = 0; at < pixels.length; at += 4) {
        // Also the faint red of a smoothed edge next to a box.
        if (pixels[at] - pixels[at + 1] > 8 && pixels[at] - pixels[at + 2] > 8) result.red++;
        if (pixels[at] === 128 && pixels[at + 1] === 128 && pixels[at + 2] === 128) result.grey++;
      }
      return result;
    }, picture.toString('base64'));
    const pageText = new PageText();
    pageText.remember(VALUE, 'login', ['https://signin.example']);
    for (const [name, spec] of Object.entries(layouts)) {
      layout = spec;
      await page.goto('https://top.example/');
      if (layout[1]) await page.evaluate(layout[1]);
      if (layout[3]) await page.frames()[1].evaluate(layout[3]);
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      // Cut in the middle of lines as well.
      const parts = Array.from({ length: Math.ceil(height / 244) }, (_, index) => ({ x: 0, y: index * 244, width: 5000, height: 300 }));
      for (const [mode, clips] of Object.entries({ view: [undefined], 'whole page': [undefined], parts })) {
        const fullPage = mode !== 'view';
        const shot = clip => () => page.screenshot({ fullPage, clip });
        const total = async picture => {
          const sum = { red: 0, grey: 0 };
          for (const clip of clips) for (const [kind, pixels] of Object.entries(await count(await picture(clip)))) sum[kind] += pixels;
          return sum;
        };
        let open = await total(clip => shot(clip)());
        // A frame in a frame is sometimes painted only after the first picture.
        for (let more = 0; more < 20 && open.red <= 500 * scale; more++) open = await total(clip => shot(clip)());
        const covered = await total(clip => takeCovered(pageText, page, shot(clip), fullPage, clip));
        assert.ok(open.red > 500 * scale, `${name}: the value is in the picture (${open.red})`);
        assert.equal(covered.red, 0, `${name}, ${mode}`);
        // A turned place needs the box around it, and in a large element the whole line is covered.
        const most = layout[5] ?? (name.includes('SVG') ? 30_000 : 50_000);
        assert.ok(covered.grey < most * scale * scale * (mode === 'parts' ? 1.5 : 1), `${name}: only the place is covered (${covered.grey})`);
      }
    }
  });
}
