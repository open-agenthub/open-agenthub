// Starts the real backend without a cluster, on port 8080 and an EMPTY database.
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export async function startBackend(name) {
  const [dll, database, work] = process.argv.slice(2), psql = process.env.PSQL
  if (!dll || !database || !work || !psql) { console.error(`usage: PSQL=<psql with its connection options> node ${name} <AgentHub.Api.dll> <Npgsql connection string, EMPTY database> <work folder>`); process.exit(2) }
  // The backend refuses to start without this file; nothing answers at the address.
  const kube = path.join(os.homedir(), '.kube/config')
  let madeKube = true
  fs.mkdirSync(path.dirname(kube), { recursive: true })
  // "wx" never touches a file that is there already, and only our own is removed again.
  try { fs.writeFileSync(kube, 'apiVersion: v1\nkind: Config\nclusters: [{name: x, cluster: {server: "https://127.0.0.1:1"}}]\nusers: [{name: x, user: {token: x}}]\ncontexts: [{name: x, context: {cluster: x, user: x}}]\ncurrent-context: x\n', { flag: 'wx' }) } catch (e) { if (e.code !== 'EEXIST') throw e; madeKube = false }
  fs.mkdirSync(work, { recursive: true })
  // Kept for the next start on the same database, whose keys are encrypted with it.
  if (!fs.existsSync(work + '/cert.pem')) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=proof', '-keyout', work + '/key.pem', '-out', work + '/cert.pem'], { stdio: 'ignore' })
  const log = fs.openSync(work + '/backend.log', 'w')
  const backend = spawn(process.env.DOTNET || 'dotnet', [dll], { cwd: work, stdio: ['ignore', log, log], env: { ...process.env, ASPNETCORE_URLS: 'http://127.0.0.1:8080', ConnectionStrings__Postgres: database, Auth__InsecureDevMode: 'true', Browser__Enabled: 'false',
    DataProtection__CertificatePem: fs.readFileSync(work + '/cert.pem', 'utf8'), DataProtection__PrivateKeyPem: fs.readFileSync(work + '/key.pem', 'utf8') } })
  const call = async (method, url, body) => { const r = await fetch('http://127.0.0.1:8080/api' + url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); const text = await r.text(); return { status: r.status, bytes: text.length, body: text ? JSON.parse(text) : null } }
  const sql = text => execFileSync(psql.split(' ')[0], [...psql.split(' ').slice(1), '-v', 'ON_ERROR_STOP=1', '-qAtc', text], { encoding: 'utf8' }).trim()
  const stop = () => { backend.kill('SIGTERM'); if (madeKube) fs.rmSync(kube) }
  let up = false
  for (let i = 0; i < 120 && !up && backend.exitCode === null; i++) { up = await fetch('http://127.0.0.1:8080/healthz').then(r => r.ok, () => false); if (!up) await new Promise(ok => setTimeout(ok, 500)) }
  if (!up) { stop(); throw new Error('the backend did not start, see ' + work + '/backend.log') }
  const me = (await call('GET', '/admin/access')).body.user
  return { call, sql, stop, me }
}
