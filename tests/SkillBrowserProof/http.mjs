// See README.md. The real backend over HTTP: a few skills saved through the API, then 3000 more in the database.
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const [dll, database, work] = process.argv.slice(2), psql = process.env.PSQL
if (!dll || !database || !work || !psql) { console.error('usage: PSQL=<psql with its connection options> node http.mjs <AgentHub.Api.dll> <Npgsql connection string, EMPTY database> <work folder>'); process.exit(2) }
// The backend refuses to start without this file; nothing answers at the address.
const kube = path.join(os.homedir(), '.kube/config')
let madeKube = true
fs.mkdirSync(path.dirname(kube), { recursive: true })
// "wx" never touches a file that is there already, and only our own is removed again.
try { fs.writeFileSync(kube, 'apiVersion: v1\nkind: Config\nclusters: [{name: x, cluster: {server: "https://127.0.0.1:1"}}]\nusers: [{name: x, user: {token: x}}]\ncontexts: [{name: x, context: {cluster: x, user: x}}]\ncurrent-context: x\n', { flag: 'wx' }) } catch (e) { if (e.code !== 'EEXIST') throw e; madeKube = false }
fs.mkdirSync(work, { recursive: true })
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=proof', '-keyout', work + '/key.pem', '-out', work + '/cert.pem'], { stdio: 'ignore' })
const log = fs.openSync(work + '/backend.log', 'w')
const backend = spawn(process.env.DOTNET || 'dotnet', [dll], { cwd: work, stdio: ['ignore', log, log], env: { ...process.env, ASPNETCORE_URLS: 'http://127.0.0.1:8080', ConnectionStrings__Postgres: database, Auth__InsecureDevMode: 'true', Browser__Enabled: 'false',
  DataProtection__CertificatePem: fs.readFileSync(work + '/cert.pem', 'utf8'), DataProtection__PrivateKeyPem: fs.readFileSync(work + '/key.pem', 'utf8') } })
let failed = 0
const say = (ok, text) => { if (!ok) failed++; console.log((ok ? 'PASS ' : 'FAIL ') + text) }
const call = async (method, url, body) => { const r = await fetch('http://127.0.0.1:8080/api' + url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); const text = await r.text(); return { status: r.status, bytes: text.length, body: text ? JSON.parse(text) : null } }
const sql = text => execFileSync(psql.split(' ')[0], [...psql.split(' ').slice(1), '-v', 'ON_ERROR_STOP=1', '-qAtc', text], { encoding: 'utf8' }).trim()
try {
  let up = false
  for (let i = 0; i < 120 && !up && backend.exitCode === null; i++) { up = await fetch('http://127.0.0.1:8080/healthz').then(r => r.ok, () => false); if (!up) await new Promise(ok => setTimeout(ok, 500)) }
  if (!up) throw new Error('the backend did not start, see ' + work + '/backend.log')
  const me = (await call('GET', '/admin/access')).body.user
  const shop = (await call('POST', '/projects', { name: 'Web shop' })).body.id
  const made = (await call('POST', '/skills', { name: 'checkout', description: 'Two invoices', content: '# v1', projectId: shop, files: [{ path: 'run.sh', content: 'true' }] })).body
  await call('PUT', '/skills/' + made.id, { name: 'checkout', description: 'Two invoices', content: '# v2', comment: 'Both payments count' })
  await call('POST', '/skills', { name: 'notes', description: 'Weekly notes', content: '# notes' })

  const libraries = await call('GET', '/skills/libraries')
  say(libraries.status === 200 && libraries.body.total === 2 && libraries.body.searchByMeaning === false, 'libraries: ' + JSON.stringify(libraries.body))
  const page = (await call('GET', '/skills/browse?library=project:' + shop)).body, item = page.items[0]
  say(page.total === 1 && item.savedBy.kind === 'you' && item.comment === 'Both payments count' && item.fileCount === 1 && item.version === 2, 'browse: ' + JSON.stringify(item))
  say((await call('GET', '/skills/browse?q=weekly')).body.items.map(i => i.name).join() === 'notes', 'search over all libraries')
  say((await call('GET', '/skills/browse?session=missing')).status === 404, 'an unknown session is 404')
  say((await call('GET', '/skills/browse?limit=101')).status === 400, 'a limit above 100 is 400')
  say((await call('GET', `/skills/${made.id}/versions`)).body.every(v => v.savedBy.kind === 'you' && v.createdBy === me), 'versions carry savedBy and still createdBy')
  say((await call('GET', '/skills/' + made.id)).body.content === '# v2', 'one skill is still reached by its id')

  // Every skill of the page saved by a session of its own: the most lookups one page can cause.
  sql(`INSERT INTO skills (id, owner, name, description, version, search_text, updated_at) SELECT 'bulk'||i, '${me}', 'bulk-skill-'||i, repeat('What it is good for. ', 8), 3, repeat('word'||i||' invoice text ', 300), now() - i * interval '1 minute' FROM generate_series(1,3000) i;
    INSERT INTO skill_versions (skill_id, version, name, content, created_by, comment) SELECT 'bulk'||i, v, 'bulk-skill-'||i, 'x', 'session:s'||i, 'why' FROM generate_series(1,3000) i, generate_series(1,3) v;
    INSERT INTO sessions (id, owner, title, agent_session_id, callback_token, mode) SELECT 's'||i, '${me}', 'Session '||i, 'a'||i, 't'||i, 'Interactive' FROM generate_series(1,3000) i; ANALYZE;`)
  const named = (await call('GET', '/skills/browse?limit=100&offset=100')).body
  say(named.total === 3002 && named.nextOffset === 200 && named.items.every(i => i.savedBy.name?.startsWith('Session ')), '3002 skills: a page of 100, each with its session by name')
  for (const [name, url] of [['libraries', '/skills/libraries'], ['first page (50)', '/skills/browse'], ['page of 100', '/skills/browse?limit=100'], ['search that all 3000 match', '/skills/browse?q=invoice'], ['the same in the old search', '/skills/search?q=invoice&limit=50'], ['search that one matches', '/skills/browse?q=word77'], ['skills of a session', '/skills/browse?session=s5'], ['the old list', '/skills']]) {
    const times = []; let answer
    for (let i = 0; i < 12; i++) { const t = performance.now(); answer = await call('GET', url); times.push(performance.now() - t) }
    times.sort((a, b) => a - b)
    console.log(`TIME ${name}: middle ${Math.round(times[6])} ms, slowest ${Math.round(times[11])} ms, ${Math.round(answer.bytes / 1024)} KiB`)
  }
} catch (e) { say(false, String(e.stack || e)) } finally {
  backend.kill('SIGTERM'); if (madeKube) fs.rmSync(kube)
}
console.log(failed ? failed + ' failed' : 'ALL PASS'); process.exit(failed ? 1 : 0)
