// Run while the image is built: does OpenCode's built-in npm installer read installer.npmrc, which
// the Dockerfile puts next to the OpenCode binary? A version that looks elsewhere still installs and
// prints its version, and the first sign would be sessions that run out of memory.
//   node installer-check.mjs <opencode binary> <npmrc next to it>
// The answer comes from a registry of our own, whose address is only in that file for the moment.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const SDK = '@opencode-ai/plugin';
const [cli, npmrc] = process.argv.slice(2);
const shipped = fs.readFileSync(npmrc, 'utf8');
const version = execFileSync(cli, ['--version'], { encoding: 'utf8' }).trim();
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-check-'));
const repo = path.join(home, 'repo'), sdk = path.join(home, 'sdk', 'package');
for (const dir of [path.join(repo, '.opencode', 'agent'), sdk]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(repo, '.opencode/agent/reviewer.md'), '---\ndescription: sample\nmode: subagent\n---\nsample\n');
fs.writeFileSync(path.join(sdk, 'package.json'), JSON.stringify({ name: SDK, version, main: 'index.js' }));
fs.writeFileSync(path.join(sdk, 'index.js'), '');
execFileSync('tar', ['czf', path.join(home, 'sdk.tgz'), '-C', path.dirname(sdk), 'package']);

const asked = [];
const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url);
  req.resume();
  asked.push(url);
  if (url === '/sdk.tgz') return res.end(fs.readFileSync(path.join(home, 'sdk.tgz')));
  const found = url === '/' + SDK;
  res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
  const dist = { tarball: `http://127.0.0.1:${server.address().port}/sdk.tgz` };
  res.end(JSON.stringify(found ? { name: SDK, 'dist-tags': { latest: version }, versions: { [version]: { name: SDK, version, dist } } } : {}));
});
await new Promise(done => server.listen(0, '127.0.0.1', done));

const installed = () => fs.existsSync(path.join(repo, '.opencode/node_modules', SDK, 'index.js'));
const wait = async (ms, until) => { for (const end = Date.now() + ms; Date.now() < end && !until();) await new Promise(done => setTimeout(done, 100)); };
let child;
try {
  fs.writeFileSync(npmrc, `${shipped}registry=http://127.0.0.1:${server.address().port}/\n`);
  child = spawn(cli, ['serve', '--port', '0', '--hostname', '127.0.0.1'], { cwd: repo, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { HOME: home, PATH: process.env.PATH, TMPDIR: home, OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1' } });
  let out = '';
  child.stdout.on('data', part => { out += part; });
  const address = () => /http:\/\/127\.0\.0\.1:\d+/.exec(out)?.[0];
  await wait(30_000, address);
  // The first request for a project is what loads its configuration and starts the install.
  if (address()) fetch(`${address()}/config?directory=${encodeURIComponent(repo)}`).catch(() => {});
  // Not longer without a sign: an installer that missed the file is asking the public registry now,
  // and its audit is what needs the memory.
  await wait(15_000, () => asked.length);
  if (asked.length) await wait(60_000, installed);
  // The audit, if there is one, follows the download.
  if (installed()) await wait(5_000, () => asked.some(url => url.includes('/security/')));
} finally {
  fs.writeFileSync(npmrc, shipped);
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  server.close();
  server.closeAllConnections();
}
fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

const audited = asked.some(url => url.includes('/security/'));
if (!asked.includes('/sdk.tgz') || audited) {
  console.error(`OpenCode ${version}: ${audited ? 'its installer still runs the npm audit' : `its installer did not use ${npmrc}`}.
Requests seen: ${asked.join(' ') || 'none'}
Find out where this version's installer reads its global npm configuration, and put installer.npmrc there.
See "OpenCode installs in a repository (#1034)" in docs/agent-runtime-updates.md.`);
  process.exit(1);
}
console.log(`OpenCode ${version} reads ${npmrc}, no audit`);
process.exit(0);
