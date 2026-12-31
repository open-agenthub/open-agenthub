// Real Chromium and the real supervisor, given what the hub gives the browser of a run: an empty callback address.
// Two runs in a row, then the memory of a browser on ordinary pages.
// Usage: AGENTHUB_TEST_BROWSER_EXECUTABLE=... node browser.mjs [url ...]
import fs from 'node:fs';
import http from 'node:http';
import { launchBrowser } from '../../browser-runtime/test/launch-browser.mjs';
import { BrowserSupervisor } from '../../browser-runtime/supervisor.mjs';

const listen = async handler => {
  const server = http.createServer(handler);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
};
const site = await listen((request, response) => {
  if (request.url === '/login') response.setHeader('Set-Cookie', 'session=synthetic; Max-Age=86400; Path=/; HttpOnly');
  response.end(request.headers.cookie?.includes('session=') ? 'signed in' : 'signed out');
});
let requests = 0;
const hub = await listen((_, response) => { requests += 1; response.end('{}'); });

const children = () => {
  const parents = new Map(fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(pid => {
    try { return [Number(pid), Number(/^PPid:\s*(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))[1])]; } catch { return [0, 0]; }
  }));
  const own = pid => { for (let at = parents.get(pid); at; at = parents.get(at)) if (at === process.pid) return true; return false; };
  return [...parents.keys()].filter(own);
};
// PSS divides shared pages between the processes that map them, so the sum counts each page once.
const megabytes = () => Math.round(children().reduce((sum, pid) => {
  try { return sum + Number(/^Pss:\s*(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))[1]); } catch { return sum; }
}, 0) / 1024);

async function run(callbackUrl, use) {
  const cleanup = [];
  const supervisor = new BrowserSupervisor({ callbackUrl, token: 'dummy', healthPort: 0 });
  try {
    supervisor.cdpUrl = await launchBrowser({ diagnostic() {} }, cleanup);
    await supervisor.start();
    const result = await use(supervisor.context.pages()[0] ?? await supervisor.context.newPage(), supervisor);
    await supervisor.checkpoint();
    return result;
  } finally {
    await supervisor.shutdown();
    // Chromium's children may still write into the profile for a moment after it was killed.
    for (const step of cleanup.reverse()) await step().catch(() => new Promise(done => setTimeout(done, 1_000)).then(step));
  }
}
const visit = async (page, path = '/') => { await page.goto(site.base + path); return page.textContent('body'); };

let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${detail}`); };

const first = await run('', async page => { await visit(page, '/login'); return visit(page); });
const second = await run('', page => visit(page));
check('the first run signs in', first === 'signed in');
check('the second run starts signed out', second === 'signed out');
// The same supervisor with an address does ask for the storage, so the count above means something.
const silent = requests;
await run(`${hub.base}/state`, page => visit(page));
check('no request for the storage in either run', silent === 0 && requests > 0, `(${silent}; with an address ${requests})`);

const memory = await run('', async page => {
  const seen = [['empty page', megabytes()]];
  for (const url of process.argv.slice(2)) {
    try { await page.goto(url, { waitUntil: 'load', timeout: 20_000 }); } catch (error) { seen.push([`${url} (${error.name})`, megabytes()]); continue; }
    await new Promise(done => setTimeout(done, 3_000));
    seen.push([url, megabytes()]);
  }
  return seen;
});
for (const [what, size] of memory) console.log(`     ${String(size).padStart(5)} MiB ${what}`);
site.close(); hub.close();
process.exit(failed ? 1 : 0);
