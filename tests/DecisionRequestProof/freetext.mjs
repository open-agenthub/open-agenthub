// Chromium half of the #795 proof: while a real CLI waits in decision_request (proof.mjs with
// ANSWER_BY=browser ANSWER_TEXT=…), the owner answers it in their own words. SURFACE=inbox does it on
// Home with the keyboard ("t", Enter), SURFACE=session above the session's conversation on a phone
// with a finger. Before that it takes the screenshots: 1440 px with a mouse and 390 px touch, light and
// dark. SHOTS_ONLY=1 stops there, for the "before" pictures of an older build.
//
//   APP=http://127.0.0.1:5173 HOST=http://127.0.0.1:8081 SESSION=s-claude SURFACE=inbox ANSWER_TEXT=… OUT=<dir> \
//   PW=<dir with node_modules/playwright> node freetext.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { chromium } = createRequire(path.join(process.env.PW, 'x.js'))('playwright');
const { APP: app, SESSION: session = 's-claude', SURFACE: surface = 'inbox', ANSWER_TEXT: typed } = process.env;
const host = process.env.HOST || 'http://127.0.0.1:8081';
const out = process.env.OUT || '.';
const tag = process.env.TAG || 'after';
const checks = [];
const check = (ok, what, detail) => { checks.push({ ok: !!ok, what }); console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`); };
const api = async (user, url) => (await fetch(`${host}${url}`, { headers: { 'X-Proof-User': user } })).json();
const sleep = ms => new Promise(r => setTimeout(r, ms));

let decision;
for (let i = 0; i < 120 && !decision; i++) {
  decision = (await api('alice', '/api/decisions')).find(d => d.sessionId === session && d.status === 'pending');
  if (!decision) await sleep(500);
}
await fetch(`${host}/__as/alice`, { method: 'POST' });
const url = surface === 'inbox' ? app : `${app}/s/${session}?decision=${decision.id}`;
const selector = surface === 'inbox' ? `[data-inbox-item="decision:${decision.id}"]` : `[data-decision-banner="${decision.id}"]`;
const browser = await chromium.launch({ args: ['--no-sandbox'] });
const errors = [];

async function open(width, scheme) {
  const phone = width < 600;
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, colorScheme: scheme, hasTouch: phone, isMobile: phone });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(url);
  const card = page.locator(selector);
  await card.waitFor({ timeout: 20_000 });
  await sleep(500);
  return { context, page, card };
}

for (const width of [1440, 390]) for (const scheme of ['light', 'dark']) {
  const { context, page, card } = await open(width, scheme);
  await page.screenshot({ path: path.join(out, `${tag}-${surface}-${width}-${scheme}.png`) });
  if (process.env.SHOTS_ONLY !== '1' && scheme === 'light') {
    const boxes = await card.locator('.answer-controls').locator('button, textarea').evaluateAll(nodes => nodes.map(n => {
      const r = n.getBoundingClientRect();
      return { what: n.textContent.trim() || n.placeholder, w: r.width, h: r.height, bottom: r.bottom };
    }));
    const least = width < 600 ? 44 : 24;
    check(boxes.length === 4 && boxes.every(b => b.w >= least && b.h >= least), `${width}: two options, the field and Send are at least ${least} px`,
      boxes.map(b => `${b.what} ${Math.round(b.w)}×${Math.round(b.h)}`).join(', '));
    if (width >= 600) check(boxes.every(b => b.h < 44), `${width}: controls stay compact with a mouse`);
    check(boxes.every(b => b.bottom <= (width < 600 ? 844 : 900)), `${width}: every control is on screen without scrolling`);
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}: no horizontal scrolling`);
    const field = card.locator('[data-decision-text]');
    const before = (await card.boundingBox()).height;
    await field.fill('Only the API today');
    check(Math.abs((await card.boundingBox()).height - before) < 1, `${width}: typing one line moves nothing`);
    await field.fill(Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'));
    const tall = (await field.boundingBox()).height;
    check(tall > 60 && tall < 170, `${width}: a long answer grows the field to a bound and then scrolls`, `${Math.round(tall)} px`);
    await field.fill('Only the API today, the database on Monday.\nTell me when it is done.');
    await page.screenshot({ path: path.join(out, `${tag}-${surface}-${width}-typed.png`) });
  }
  await context.close();
}

if (process.env.SHOTS_ONLY !== '1') {
  const { page, card } = await open(surface === 'inbox' ? 1440 : 390, 'light');
  const field = card.locator('[data-decision-text]');
  const status = async () => (await api('alice', `/api/decisions/${decision.id}`)).status;
  // Nothing but a deliberate key on an option may answer, and a refused answer keeps focus and text.
  const posts = [];
  await page.route('**/api/decisions/*/answer', route => { posts.push(route.request().postData()); return route.fulfill({ status: 503, body: '{}' }); });
  const active = () => page.evaluate(() => document.activeElement?.dataset?.decisionOption ?? document.activeElement?.type ?? document.activeElement?.tagName);
  const press = (key, repeat) => page.evaluate(([k, r]) => document.activeElement.dispatchEvent(
    new KeyboardEvent('keydown', { key: k, repeat: r, bubbles: true, cancelable: true })), [key, repeat]);
  await field.fill('a draft');
  await card.locator('button[type="submit"]').focus();
  await page.keyboard.press('1');
  await sleep(300);
  check(posts.length === 0 && await field.inputValue() === 'a draft', 'a digit on Send answers nothing and keeps the text', posts.join());
  posts.length = 0;
  const option = card.locator('[data-decision-option="1"]');
  await option.focus();
  await press('1', true);
  await sleep(300);
  check(posts.length === 0, 'a held digit on an option answers nothing', posts.join());
  posts.length = 0;
  if (surface === 'inbox') {
    await page.locator('[data-needs-you]').focus();
    await press('1', true);
    await sleep(300);
    check(posts.length === 0, 'a held digit in the list answers nothing', posts.join());
    posts.length = 0;
  }
  for (const [what, control, focus] of [['option', option, '1'], ['Send', card.locator('button[type="submit"]'), 'submit'], ['field', field, 'textarea']]) {
    await control.focus();
    await page.keyboard.press('Enter');
    await card.locator('[role="alert"]').waitFor();
    await sleep(300);
    const now = await active();
    check(posts.length === 1 && now === focus, `after a refused answer (503) the focus is back on the ${what}`, `focus: ${now}, sent: ${posts.length}`);
    posts.length = 0;
  }
  check(await field.inputValue() === 'a draft', 'and the typed text is still there');
  await page.unroute('**/api/decisions/*/answer');
  await field.fill('');
  if (surface === 'inbox') {
    await page.locator('[data-needs-you]').focus();
    while (await card.getAttribute('data-inbox-selected') !== 'true') await page.keyboard.press('j');
    await page.keyboard.press('t');
    check(await field.evaluate(n => n === document.activeElement), '"t" puts the cursor into the field');
    await page.keyboard.type('12');
    await sleep(500);
    check(await field.inputValue() === '12' && await status() === 'pending', 'digits typed there are text, not options');
    await page.keyboard.press('Escape');
    check(await page.locator('[data-needs-you]').evaluate(n => n === document.activeElement), 'Escape gives the list its keys back');
    await field.fill('');
    await card.locator('[data-decision-option="1"]').focus();
    await page.keyboard.press('Tab');
    check(await field.evaluate(n => n === document.activeElement), 'Tab from the last option reaches the field');
    await page.keyboard.type(typed);
    await page.keyboard.press('Enter');
  } else {
    await field.tap();
    await field.fill(typed);
    await card.locator('button[type="submit"]').tap();
  }
  let stored;
  for (let i = 0; i < 40 && stored?.status !== 'answered'; i++) { await sleep(250); stored = await api('alice', `/api/decisions/${decision.id}`); }
  check(stored?.answer === typed && stored.answerOption === null && stored.answeredBy === 'alice' && stored.answeredVia === 'web',
    `the typed answer from the ${surface} is stored as the owner's, not as an option`, stored?.answer);
  await card.waitFor({ state: 'detached', timeout: 10_000 });
  check(errors.length === 0, 'no page errors', errors.join(' | '));
}
await browser.close();
const result = { surface, pass: checks.every(c => c.ok), passed: checks.filter(c => c.ok).length, total: checks.length };
console.log(`RESULT ${JSON.stringify(result)}`);
fs.writeFileSync(path.join(out, `freetext-${surface}.json`), JSON.stringify({ result, checks }, null, 2));
process.exit(result.pass ? 0 : 1);
