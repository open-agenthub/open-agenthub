import { spawn } from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path'
if (!process.env.WORK || !process.env.CLAUDE_BIN) { console.error('Set WORK and CLAUDE_BIN, see README.md.'); process.exit(2) }
export const here = new URL('.', import.meta.url).pathname, dir = process.env.WORK + '/', BIN = process.env.CLAUDE_BIN
export const T = { SETUP: 'sk-ant-oat01-' + 'SETUP'.repeat(16) + '-AA', SETUP2: 'sk-ant-oat01-' + 'SETUPTWO'.repeat(10) + '-BB', KEY: 'sk-ant-api03-' + 'APIKEY'.repeat(14) + '-AA', LOGIN: 'sk-ant-oat01-at-1' + 'L'.repeat(70) }
export function home(name, file) {
  const d = dir + 'homes/' + name; fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d + '/.claude', { recursive: true }); fs.mkdirSync(d + '/work')
  if (file) fs.writeFileSync(d + '/.claude/.credentials.json', JSON.stringify(file), { mode: 0o600 })
  fs.writeFileSync(d + '/.claude.json', JSON.stringify({ hasCompletedOnboarding: true, projects: { [d + '/work']: { hasTrustDialogAccepted: true } }, customApiKeyResponses: { approved: [T.KEY.slice(-20)], rejected: [] } }))
  return d
}
export const LOGINFILE = () => ({ claudeAiOauth: { accessToken: T.LOGIN, refreshToken: 'rt-1', expiresAt: Date.now() + 8 * 3600e3, scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'], subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' } })
export const env = (d, more, port = 18443) => ({ PATH: '/usr/bin:/bin', HOME: d, TERM: 'xterm-256color', LANG: 'C.UTF-8', HTTPS_PROXY: 'http://127.0.0.1:' + port, HTTP_PROXY: 'http://127.0.0.1:' + port, NODE_EXTRA_CA_CERTS: dir + 'ca.pem', DISABLE_AUTOUPDATER: '1', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', ...more })
export const oneLine = text => String(text).replace(/[\r\n]+/g, ' ')
export const events = (f = 'events2.jsonl') => fs.existsSync(dir + f) ? fs.readFileSync(dir + f, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
export const clear = (f = 'events2.jsonl') => fs.writeFileSync(dir + f, '')
export const setMode = (q = '', port = 18443) => fetch(`http://127.0.0.1:${port}/mode?${q}`)
export function run(d, more, args, { stdio, port } = {}) {
  return new Promise(ok => { const p = spawn(BIN, args, { cwd: d + '/work', env: env(d, more, port), stdio: stdio || ['ignore', 'pipe', 'pipe'] }); let out = '', err = ''; p.stdout.on('data', x => out += x); p.stderr.on('data', x => err += x); const t = setTimeout(() => p.kill('SIGKILL'), 50000); p.on('exit', code => { clearTimeout(t); ok({ code, out, err }) }) })
}
export function filesWith(d, text) { const hits = []; const walk = p => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const f = path.join(p, e.name); if (e.isDirectory()) walk(f); else if (e.isFile() && fs.readFileSync(f).includes(text)) hits.push(path.relative(d, f)) } }; walk(d); return hits }
