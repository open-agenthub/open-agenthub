import { spawn } from 'node:child_process'; import fs from 'node:fs'; import http from 'node:http'
import { T, BIN, home, env, events, clear, setMode, LOGINFILE, dir, filesWith, oneLine } from './lib.mjs'
const sleep = ms => new Promise(r => setTimeout(r, ms)), [which, port] = process.argv.slice(2), E = `events-${which}.jsonl`, P = +port
const limits = [], seen = new Map(); const hub = http.createServer((q, s) => { let b = ''; q.on('data', x => b += x); q.on('end', () => { const last = q.url.split('/').pop(); seen.set(last, (seen.get(last) || 0) + 1); if (q.url.endsWith('/limit')) limits.push(b); s.setHeader('content-type', 'application/json'); s.end('{"messages":[]}') }) })
if (which === 'limit') await new Promise(r => hub.listen(18999, '127.0.0.1', r))
function start(d, more, args = []) {
  const p = spawn('script', ['-qfc', `stty rows 50 cols 160; exec ${BIN} ${args.join(' ')}`, '/dev/null'], { cwd: d + '/work', env: { ...env(d, more, P), SHELL: '/bin/sh' }, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
  const t = { raw: '', p, text: () => t.raw.replace(/\x1b\[(\d*)C/g, (_, n) => ' '.repeat(+n || 1)).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_78=>]/g, '').replace(/\r/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n') }
  p.stdout.on('data', x => t.raw += x)
  t.type = async s => { for (const c of s) { p.stdin.write(c); await sleep(15) } await sleep(400); p.stdin.write('\r') }
  t.until = async (f, ms = 15000) => { const e = Date.now() + ms; while (Date.now() < e) { if (f()) return true; await sleep(150) } return false }
  t.stop = async () => { try { process.kill(-p.pid, 'SIGTERM') } catch {} await sleep(800); try { process.kill(-p.pid, 'SIGKILL') } catch {} }
  return t
}
const msgs = () => events(E).filter(e => e.path === '/v1/messages').map(e => e.who.split(' ')[0]), ready = t => t.until(() => /shortcuts|\? for|❯|Try "/.test(t.text()), 20000).then(() => sleep(1500))
const turn = async (t, s) => { const n = msgs().length; await t.type(s); const ok = await t.until(() => msgs().length > n); await sleep(1800); return ok ? [...new Set(msgs().slice(n))].join(',') : 'NO CALL' }
const V = { CLAUDE_CODE_OAUTH_TOKEN: T.SETUP }; clear(E); await setMode('', P)
const around = (s, re, n = 14) => { const l = s.split('\n'), i = l.findLastIndex(x => re.test(x)); return i < 0 ? '(not found) ' + l.slice(-12).join(' / ') : l.slice(Math.max(0, i - 3), i + n).map(x => '   ' + x.trim()).join('\n') }
if (which === 'status') for (const [n, f, m] of [['setup token', null, V], ['sign-in', LOGINFILE(), {}]]) {
  const t = start(home('tui-' + n.replace(' ', ''), f), m); await ready(t); console.log('== ' + n + '\n start: ' + t.text().split('\n').filter(l => /Claude (Max|API|Pro)|Billing|API Usage/i.test(l)).slice(0, 2).map(x => x.trim()).join(' | ')); t.raw = ''; await t.type('/status'); await sleep(2500); console.log(around(t.text(), /Login method|Auth token|Version/)); await t.stop() }
if (which === 'screen') { // The raw bytes of the real terminal, without the mod, through the detector of the session agent at $AGENT.
  const { createRequire } = await import('node:module'), need = createRequire(import.meta.url), { createLimitDetector } = need(process.env.AGENT + '/common/limit-detector.js'), { limitPatterns } = need(process.env.AGENT + '/claude/driver.js')
  for (const claim of ['five_hour', 'seven_day']) { await setMode('', P); const t = start(home('scr-' + claim, LOGINFILE()), {}); await ready(t); await turn(t, 'hello'); await setMode('LOGIN=429&claim=' + claim, P); const from = t.raw.length; await turn(t, 'again'); await sleep(2000)
    const hits = []; const det = createLimitDetector({ patterns: limitPatterns, onHit: h => hits.push(h) }); det.feedTerminal(t.raw.slice(from)); const i = t.raw.indexOf('hit', from)
    console.log(claim + ': ' + (hits.length ? 'reported "' + hits[0].detail.slice(0, 90) + '"' : 'NOT REPORTED') + '\n  raw: ' + JSON.stringify(t.raw.slice(Math.max(from, i - 30), i + 90))); await t.stop() } }
if (which === 'refused') for (const [n, f, m, who, code] of [['setup token', null, V, 'SETUP', '401'], ['setup token', null, V, 'SETUP', '403'], ['sign-in', LOGINFILE(), {}, 'LOGIN', '401']]) {
  await setMode('policy=none', P); const t = start(home('refu-' + n.replace(' ', '') + code, f), { ...m, CLAUDE_CODE_MAX_RETRIES: '1' }); await ready(t); await turn(t, 'hello'); await setMode(who + '=' + code + '&policy=none', P); t.raw = ''; await turn(t, 'again'); await sleep(7000)
  console.log('== ' + n + ' ' + code + ': ' + t.text().split('\n').map(x => x.trim()).filter(x => /authenticat|login|401|403|revoked|token/i.test(x)).slice(-3).join(' | ').slice(0, 330)); await t.stop() }
if (which === 'model') { const F = more => ({ claudeAiOauth: { accessToken: T.SETUP, scopes: ['user:inference'], ...more } })
  for (const [n, f, m, cmd] of [['variable', null, V, '/model'], ['token in a login file', F(), {}, '/model'], ['token in a login file that says max', F({ subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' }), {}, '/model'], ['variable, ANTHROPIC_MODEL=opus', null, { ...V, ANTHROPIC_MODEL: 'opus' }, null], ['variable', null, V, '/login'], ['variable', null, V, '/usage']]) {
    await setMode('policy=none', P); const t = start(home('mod-' + n.replace(/\W+/g, '') + (cmd || '').slice(1), f), m); await ready(t); clear(E)
    if (!cmd) { await turn(t, 'hello'); console.log('== ' + n + ' sends model ' + [...new Set(events(E).filter(e => e.path === '/v1/messages').map(e => e.model))]); await t.stop(); continue }
    t.raw = ''; await t.type(cmd); await sleep(3000); console.log('== ' + n + ' ' + cmd + '\n' + t.text().split('\n').map(x => x.trim()).filter(x => x && !/^[─╭╰│▔▁]+$/.test(x)).slice(-16).map(x => '   ' + x.slice(0, 170)).join('\n')); await t.stop() } }
if (which === 'policy') for (const pol of ['empty', '404', '403', 'none']) { await new Promise(r => hub.listening ? r() : hub.listen(18999, '127.0.0.1', r)); seen.clear(); limits.length = 0; await setMode('policy=' + pol, P); const t = start(home('pol-' + pol), { ...V, CLAUDE_CODE_PLUGIN_DIRS: dir + 'mod', AGENTHUB_MOD_TOKEN: 'x'.repeat(32) }); await ready(t); await turn(t, 'hello'); await setMode('SETUP=429&policy=' + pol, P); await turn(t, 'again'); await sleep(2500); console.log(oneLine('setup token, policy answer ' + pol + ': mod requests ' + JSON.stringify([...seen]) + ' limit ' + limits.join())); await t.stop() }
if (which === 'limit') for (const [n, f, m, who] of [['setup token', null, V, 'SETUP'], ['sign-in', LOGINFILE(), {}, 'LOGIN']]) {
  limits.length = 0; await setMode('', P); const t = start(home('lim-' + n.replace(' ', ''), f), { ...m, CLAUDE_CODE_PLUGIN_DIRS: dir + 'mod', AGENTHUB_MOD_TOKEN: 'x'.repeat(32) }); await ready(t); await turn(t, 'hello'); const before = limits.length; await setMode(who + '=429', P); await turn(t, 'again'); await sleep(2500)
  console.log(oneLine('== ' + n + ' at the limit, shown: ' + (t.text().match(/You.ve hit[^\n]*/) || ['?'])[0]))
  console.log(oneLine(' mod reported before: ' + before + ', after: ' + limits.join(' ; ') + ' requests: ' + JSON.stringify([...seen]))); await t.stop() }
if (which === 'switch') {
  const d = home('sw', LOGINFILE()), c = d + '/.claude/.credentials.json', names = []
  let t = start(d, {}); await ready(t); names.push('sign-in: ' + await turn(t, 'remember the word apple')); 
  fs.writeFileSync(c + '.t', JSON.stringify({ claudeAiOauth: { accessToken: T.SETUP, scopes: ['user:inference'] } }), { mode: 0o600 }); fs.renameSync(c + '.t', c); await sleep(1200)
  names.push('file swapped to setup token, no restart: ' + await turn(t, 'second')); await t.stop()
  fs.rmSync(c); t = start(d, V, ['--continue']); await ready(t); names.push('file removed, restart with variable and --continue: ' + await turn(t, 'third') + ', old turn shown: ' + /remember the word apple/.test(t.text()))
  fs.writeFileSync(c, JSON.stringify(LOGINFILE()), { mode: 0o600 }); await sleep(1200); names.push('sign-in file put back while the variable is set, no restart: ' + await turn(t, 'fourth')); await t.stop()
  t = start(d, {}, ['--continue']); await ready(t); names.push('restart without the variable: ' + await turn(t, 'fifth')); await t.stop()
  t = start(d, { CLAUDE_CODE_OAUTH_TOKEN: T.SETUP2 }, ['--continue']); await ready(t); names.push('restart with another setup token: ' + await turn(t, 'sixth')); await t.stop()
  console.log('== switching\n ' + names.join('\n ')); console.log(' token in files at the end:', filesWith(d, T.SETUP).join(',') || 'none', filesWith(d, T.SETUP2).join(',') || 'none')
}
hub.close(); hub.closeAllConnections(); process.exit(0)
