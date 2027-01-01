import fs from 'node:fs'
import { T, dir, home, run, events, clear, setMode, LOGINFILE, filesWith } from './lib.mjs'
await setMode()
const tokenFile = more => ({ claudeAiOauth: { accessToken: T.SETUP, expiresAt: Date.now() + 300 * 864e5, scopes: ['user:inference'], ...more } })
const V = { CLAUDE_CODE_OAUTH_TOKEN: T.SETUP }, K = { ANTHROPIC_API_KEY: T.KEY }
const fd = name => { const f = dir + 'fd-' + name; fs.writeFileSync(f, T.SETUP); return fs.openSync(f, 'r') }
const CASES = { 'variable': [null, V], 'variable + login file': [LOGINFILE(), V], 'variable + API key': [null, { ...V, ...K }], 'variable + login + API key': [LOGINFILE(), { ...V, ...K }], 'login + API key': [LOGINFILE(), K], 'login': [LOGINFILE(), {}], 'token in the login file, no refresh token': [tokenFile(), {}], 'token in the login file, refreshToken null': [tokenFile({ refreshToken: null, subscriptionType: null }), {}], 'token by file descriptor 3': [null, { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3' }, true], 'nothing': [null, {}] }
for (const [name, [file, more, useFd]] of Object.entries(CASES)) {
  const d = home(name.replace(/\W+/g, '-'), file); clear()
  const r = await run(d, more, ['-p', 'say ok', '--output-format', 'stream-json', '--verbose'], useFd ? { stdio: ['ignore', 'pipe', 'pipe', fd('x')] } : {})
  const lines = r.out.trim().split('\n').map(l => { try { return JSON.parse(l) } catch { return {} } }), init = lines.find(l => l.subtype === 'init') || {}, result = lines.find(l => l.type === 'result') || {}
  const msgs = [...new Set(events().filter(e => e.path === '/v1/messages').map(e => e.who))]
  console.log(`${name.padEnd(44)} used: ${(msgs.join(', ') || '-').padEnd(20)} API key in use: ${init.apiKeySource === 'none' ? 'no ' : 'yes'} exit ${r.code} ${result.is_error ? 'ERROR ' + String(result.result).slice(0, 80) : ''} token in files: ${filesWith(d, T.SETUP).join(',') || 'none'}`)
  if (['variable', 'login', 'token in the login file, no refresh token'].includes(name)) console.log('   other calls:', [...new Set(events().filter(e => e.path !== '/v1/messages').map(e => e.path + ' ' + e.who))].join(' | '))
}
