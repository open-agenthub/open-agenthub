import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A CI runner once needed more than the 10 s the first version waited for the browser to write
// DevToolsActivePort (#214), and the failure said nothing about why. The wait is a wall-clock
// deadline on what the supervisor actually needs: the port file appears seconds before CDP
// answers /json/version (2.4 s and 4.5 s on a loaded pod). A failure says how long it waited
// and what the browser printed.
const BROWSER_READY_MS = 45_000;
const STDERR_TAIL = 8 * 1024;

/** Starts the test browser and resolves its CDP endpoint once /json/version answers. */
export async function launchBrowser(t, cleanup, home, flags = []) {
  const profile = await mkdtemp(join(home ?? tmpdir(), 'browser-test-'));
  cleanup.push(() => rm(profile, { recursive: true, force: true, maxRetries: 5 }));
  const child = spawn(process.env.AGENTHUB_TEST_BROWSER_EXECUTABLE, [
    ...flags, '--no-sandbox', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { env: home ? { ...process.env, HOME: home } : process.env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-STDERR_TAIL); });
  const exited = new Promise(resolve => child.once('exit', resolve));
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });

  const started = Date.now();
  const failure = reason => new Error(`${reason} after ${Date.now() - started} ms. Browser stderr (last ${STDERR_TAIL} bytes):\n${stderr || '(empty)'}`);
  while (Date.now() - started < BROWSER_READY_MS) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw failure(`Test browser exited (${child.exitCode ?? child.signalCode}) before CDP became ready`);
    }
    try {
      const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
      const endpoint = `http://127.0.0.1:${port}`;
      if (port && (await fetch(endpoint + '/json/version', { signal: AbortSignal.timeout(2_000) })).ok) {
        // In the log of every run, so a slow runner shows how close it came to the deadline.
        t.diagnostic(`browser CDP ready after ${Date.now() - started} ms`);
        return endpoint;
      }
    } catch {
      // Not written yet, or CDP not listening yet: both are what the deadline is for.
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw failure('Test browser did not answer /json/version');
}

// A viewer lease also requires a preparation response before the supervisor can return page text.
export const emptyBrowserState = {
  token: 'fixture',
  preparationUrl: 'https://example.com/values',
  fetch: (url, options) => url === 'https://example.com/values'
    ? Response.json({ restricted: false, entries: [] }) : fetch(url, options)
};
