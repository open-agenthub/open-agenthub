// Does a page notice whether a picture found a value in it? See README.md.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { chromium } from '../../browser-runtime/node_modules/playwright-core/index.mjs';
import { launchBrowser } from '../../browser-runtime/test/launch-browser.mjs';
import { PageText } from '../../browser-runtime/page-text.mjs';

const { PICTURE = 'browser-runtime/page-picture.mjs', REPEAT = '190', FULL = '', PAIRS = '75' } = process.env;
const { takeCovered } = await import(pathToFileURL(resolve(PICTURE)));
const VALUE = 'synthetic Value 1';
const OTHER = 'synthetic Value 2';
// How long after the start the page is asked. Fixed, or the answer would contain how long the picture took.
const ASKED_MS = 1500;

// A frame of another site that notes whatever holds up its thread and whatever changes.
const watching = text => `<body>${`<p>${text}</p>`.repeat(Number(REPEAT))}<script>
  const gaps = [], seen = [], channel = new MessageChannel();
  let last = performance.now(), turns = 0;
  channel.port1.onmessage = () => {
    const now = performance.now();
    turns++;
    if (now - last > 0.3) gaps.push([last, now - last]);
    last = now;
    channel.port2.postMessage(0);
  };
  channel.port2.postMessage(0);
  new MutationObserver(records => seen.push(records.length)).observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
  for (const type of ['beforetoggle', 'resize', 'scroll', 'focus', 'blur']) addEventListener(type, () => seen.push(type), true);
  globalThis.begin = () => { gaps.length = seen.length = turns = 0; globalThis.begun = performance.now(); };
  globalThis.report = () => {
    const sizes = gaps.map(([, size]) => size).sort((a, b) => b - a);
    const large = gaps.filter(([, size]) => size > 1);
    return {
      'busy ms': sizes.reduce((sum, size) => sum + size, 0), gaps: sizes.length, 'longest ms': sizes[0] ?? 0, 'second ms': sizes[1] ?? 0,
      'first 0.4 s busy ms': gaps.filter(([at]) => at < begun + 400).reduce((sum, [, size]) => sum + size, 0),
      'first to last ms': large.length ? large.at(-1)[0] - large[0][0] : 0,
      'turns per ms': turns / (performance.now() - begun), records: seen.length
    };
  };
</script>`;

const cleanup = [];
try {
  const endpoint = await launchBrowser({ diagnostic() {} }, cleanup, undefined, ['--site-per-process', '--window-size=800,600']);
  const browser = await chromium.connectOverCDP(endpoint);
  cleanup.push(() => browser.close());
  const [context] = browser.contexts();
  let text;
  await context.route('https://**/*', route => route.fulfill({
    contentType: 'text/html',
    body: route.request().url().includes('frame') ? watching(text) : '<p>the page</p><iframe src="https://frame.example" width=500 height=300></iframe>'
  }));
  const pageText = new PageText();
  pageText.remember(VALUE, 'login', ['https://signin.example']);
  const page = await context.newPage();
  const rows = { [VALUE]: [], [OTHER]: [] };
  const answers = { picture: 0, refused: 0 };
  for (let pair = 0; pair < Number(PAIRS); pair++) {
    // Each goes first as often, so that warming up counts for both.
    for (text of pair % 2 ? [VALUE, OTHER] : [OTHER, VALUE]) {
      await page.goto('https://top.example');
      const frame = page.frames()[1];
      await frame.waitForLoadState();
      await new Promise(done => setTimeout(done, 60));
      await frame.evaluate(() => begin());
      const begun = performance.now();
      await takeCovered(pageText, page, type => page.screenshot({ type, fullPage: !!FULL }), !!FULL).then(() => answers.picture++, () => answers.refused++);
      await new Promise(done => setTimeout(done, ASKED_MS - (performance.now() - begun)));
      rows[text].push(await frame.evaluate(() => report()));
    }
  }
  console.log(`${REPEAT} times, ${FULL ? 'whole page' : 'view'}: ${answers.picture} pictures, ${answers.refused} refused`);
  let told = false;
  for (const name of Object.keys(rows[VALUE][0])) {
    const [found, other] = [VALUE, OTHER].map(key => rows[key].map(row => row[name]).sort((a, b) => a - b));
    let larger = 0;
    for (const x of found) for (const y of other) larger += x > y ? 1 : x === y ? 0.5 : 0;
    const share = larger / found.length / other.length;
    const z = (share - 0.5) / Math.sqrt((2 * found.length + 1) / (12 * found.length ** 2));
    const median = list => list[list.length >> 1].toFixed(1);
    told ||= Math.abs(z) > 4;
    console.log(`${name.padEnd(20)} with the value ${median(found).padStart(7)}   without ${median(other).padStart(7)}   told apart ${(share * 100).toFixed(0)} % (50 is guessing), z ${z.toFixed(1)}`);
  }
  console.log(told ? 'FAIL: the page can tell' : 'PASS: no difference found');
  process.exitCode = told ? 1 : 0;
} finally {
  for (const step of cleanup.reverse()) await step();
}
