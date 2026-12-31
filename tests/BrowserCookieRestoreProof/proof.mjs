// Real Chromium, real HTTP: does a session stay signed in when its cookies cannot be read?
// Usage: AGENTHUB_TEST_BROWSER_EXECUTABLE=... node proof.mjs [path to another supervisor.mjs]
import http from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBrowser } from '../../browser-runtime/test/launch-browser.mjs';

const path = process.argv[2] ? pathToFileURL(resolve(process.argv[2])).href : '../../browser-runtime/supervisor.mjs';
const { BrowserSupervisor } = await import(path);
const MARKER = 'synthetic-marker';
const listen = async handler => {
  const server = http.createServer(handler);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
};
const site = await listen((request, response) => {
  if (request.url === '/login') response.setHeader('Set-Cookie', `session=${MARKER}; Max-Age=86400; Path=/; HttpOnly`);
  response.end(request.headers.cookie?.includes(`session=${MARKER}`) ? 'signed in' : 'signed out');
});

const state = { stored: null, fault: null, puts: 0, openReads: 0 };
const hub = await listen((request, response) => {
  if (request.url === '/state') {
    response.end(JSON.stringify({ getUrl: `${hub.base}/object`, putUrl: `${hub.base}/object` }));
  } else if (request.method === 'PUT') {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => { state.stored = body; state.puts += 1; response.end(); });
  } else if (state.fault) state.fault(response);
  else { response.statusCode = state.stored ? 200 : 404; response.end(state.stored ?? ''); }
});

const lines = [];
console.warn = (...parts) => lines.push(parts.join(' '));

// One browser from start to stop, each with a new profile like a new pod.
async function browser(use, options = {}) {
  const cleanup = [];
  const supervisor = new BrowserSupervisor({ callbackUrl: `${hub.base}/state`, token: 'dummy', healthPort: 0, ...options });
  try {
    supervisor.cdpUrl = await launchBrowser({ diagnostic() {} }, cleanup);
    const started = Date.now();
    await supervisor.start();
    const startMs = Date.now() - started;
    const page = supervisor.context.pages()[0] ?? await supervisor.context.newPage();
    const result = await use(page, supervisor);
    await supervisor.checkpoint();
    return { result, startMs };
  } finally {
    await supervisor.shutdown();
    for (const step of cleanup.reverse()) await step();
  }
}
const visit = async page => { await page.goto(site.base); return page.textContent('body'); };
const signIn = async page => { await page.goto(`${site.base}/login`); return visit(page); };

const status = code => response => { response.statusCode = code; response.end(); };
const maintenance = response => response.end('<html>maintenance</html>');
// Sends the start of the object and never ends. Counts whether the reader hangs up.
const stalled = response => {
  state.openReads += 1;
  response.on('close', () => { state.openReads -= 1; });
  response.write('{"version":1,');
};
const failing = (times, then) => { let left = times; return response => left-- > 0 ? status(503)(response) : then(response); };
const stored = response => response.end(state.stored);

const wait = milliseconds => new Promise(done => setTimeout(done, milliseconds));
// The first case keeps the real pauses between attempts, the others show the same with a tenth.
const quick = { sleep: milliseconds => wait(milliseconds / 10) };

let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(detail)}`); };

for (const [name, fault, options, second] of [
  ['storage answers 503', status(503), {}, 'signed out'],
  ['two 503, then the cookies', failing(2, stored), quick, 'signed in'],
  ['maintenance page with status 200', maintenance, quick, 'signed out'],
  ['three 503, then a maintenance page', failing(3, maintenance), quick, 'signed out'],
  ['a body that never ends', stalled, { restoreBudgetMs: 1_500 }, 'signed out'],
]) {
  Object.assign(state, { stored: null, fault: null, puts: 0, openReads: 0 });
  await browser(signIn);
  const before = state.stored;
  state.fault = fault;
  state.puts = 0;
  let openReads;
  const during = await browser(async (page, supervisor) => {
    // The server learns of the hang-up a moment after the reader did it.
    for (const until = Date.now() + 1_000; state.openReads > 0 && Date.now() < until;) await wait(10);
    openReads = state.openReads;
    // The storage is back while the browser runs, so only the supervisor's own rule protects the state.
    state.fault = null;
    await supervisor.checkpoint();
    return visit(page);
  }, options);
  const puts = state.puts;
  const kept = second === 'signed in' || state.stored === before;
  const after = await browser(visit);
  check(name, during.result === second && after.result === 'signed in' && kept && openReads === 0 && (second === 'signed in' || puts === 0),
    { during: during.result, uploads: puts, next: after.result, readsLeftOpen: openReads, startMs: during.startMs });
}

// Chromium really refuses this cookie, and its error message quotes it.
const cookie = { name: 'session', value: MARKER, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' };
Object.assign(state, { stored: JSON.stringify({ version: 1, cookies: [{ ...cookie, name: '__Host-bad' }] }), fault: null, puts: 0 });
const refused = await browser(visit);
check('every stored cookie refused', state.puts === 0 && refused.result === 'signed out', { during: refused.result, uploads: state.puts });
Object.assign(state, { stored: JSON.stringify({ version: 1, cookies: [{ ...cookie, name: '__Host-bad' }, cookie] }), puts: 0 });
const partly = await browser(visit);
check('one of two refused', state.puts > 0 && partly.result === 'signed in', { during: partly.result, uploads: state.puts });

check('no cookie value in the log', lines.length > 0 && !lines.some(line => line.includes(MARKER)), { lines: lines.length });
console.log([...new Set(lines)].map(line => line.replaceAll(MARKER, '<cookie value>')).join('\n'));
site.close(); hub.close();
process.exit(failed ? 1 : 0);
