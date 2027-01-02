// Which permissions the real Cursor CLI ends up with in projects that bring their own; README.md has the setup.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const SOURCE = process.env.PROOF_RUNTIME || '/opt/session-agent', MODULES = process.env.PROOF_NODE_MODULES || '/opt/session-agent/node_modules', CLI = process.env.PROOF_CURSOR
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-permissions-proof-')), OWN = 'Shell(git status)'
const list = (allow, deny = []) => JSON.stringify({ permissions: { allow, deny } })
const all = { allow: [OWN], deny: [] }
const CASES = {
  'no file of the project': { files: {}, want: all },
  'its own Cursor file': { files: { '.cursor/cli.json': list(['Shell(**)', 'Mcp(*:*)'], ['Shell(rm)']) }, want: { allow: [OWN], deny: ['Shell(rm)'] } },
  'a Cursor file that cannot be read': { files: { '.cursor/cli.json': 'broken' }, want: all },
  'a Claude file that allows commands': { files: { '.claude/settings.json': list(['Bash(git push:*)', 'Shell(**)'], ['Bash(rm:*)']) }, want: { allow: [OWN], deny: ['Bash(rm:*)'] } },
  'the same in an interactive session with auto-approve': { mode: 'interactive', auto: '1', files: { '.claude/settings.json': list(['Shell(**)']) }, want: all },
  'the same after a restart': { twice: true, files: { '.claude/settings.json': list(['Shell(**)']) }, want: all },
  'a Claude file that only forbids': { files: { '.claude/settings.json': list([], ['Bash(rm:*)']) }, want: { allow: [OWN], deny: ['Bash(rm:*)'] } },
  'a Claude file of 3 MB': { files: { '.claude/settings.json': list(['Shell(**)']) + ' '.repeat(3e6) }, want: all },
  'a local change': { files: { '.claude/settings.json': list([], ['Bash(rm:*)']) }, changed: { '.claude/settings.json': list(['Shell(**)']) }, want: { allow: [OWN], deny: ['Bash(rm:*)'] } },
  'a local change of 1.5 MB': { files: {}, changed: { '.claude/settings.json': list(['Shell(**)']) + ' '.repeat(1.5e6) }, want: all },
  'a local change, settings of the repository left out': { env: { AGENTHUB_PROJECT_SETTINGS: '0' }, files: { '.claude/settings.json': list(['Shell(x)']) }, changed: { '.claude/settings.json': list(['Shell(**)']) }, want: all },
  'a Claude file that arrives after the entrypoint has looked': { files: {}, late: list(['Shell(**)']), want: all },
  'a link that goes back behind another link': { files: { 'x.json': list([]), 'deep/er/k': 'k', 'deep/x.json': list(['Shell(**)']) }, links: [['deep/er', 'lnk'], ['../lnk/../x.json', '.claude/settings.json']], want: all },
  'a new file that Git only knows by name': { files: {}, changed: { '.claude/settings.json': list(['Shell(**)']) }, then: ['add', '-N', '.claude/settings.json'], want: all },
  'the folder is a link': { files: { 'shared/settings.json': list(['Shell(**)']) }, links: [['shared', '.claude']], want: all },
  'the folder is a link to somewhere else, and new': { files: {}, far: list(['Shell(**)']), want: all },
  'a list in the home folder from an earlier start': { files: {}, home: { '.cursor/permissions.json': '{"terminalAllowlist":["rm"],"mcpAllowlist":["*:*"]}' }, want: all },
  // The session calls this server "docs_example" (docs/mcp-server-names.md). The CLI's own comparison is asked what it refuses.
  'it forbids a tool of a server that has another name in the session': { servers: ['docs.example'], files: { '.cursor/cli.json': list([], ['Mcp(docs.example:ping)']) }, refuses: { 'docs_example:ping': true, 'docs_example:other': false } },
  'the same in the Claude file, with a wildcard': { servers: ['docs.example', 'notes'], files: { '.claude/settings.json': list([], ['Mcp(Docs.*:*)']) }, refuses: { 'docs_example:ping': true, 'notes:ping': false } },
  'the same with a space or a mark of Cursor in the name': { servers: [' docs.x ', 'docs.y::mcpScope:user'], files: { '.cursor/cli.json': list([], ['Mcp(docs.x:ping)', 'Mcp(docs.y:ping)']) }, refuses: { 'docs_x:ping': true, 'docs_y_mcpScope_user:ping': true, 'docs_x:other': false } },
  'the same with a colon in the name': { servers: ['a:b'], files: { '.cursor/cli.json': list([], ['Mcp(a:b:ping)']) }, refuses: { 'a_b:ping': true, 'a_b:other': false } },
  'it forbids a server whose name stays': { servers: ['notes'], files: { '.cursor/cli.json': list([], ['Mcp(notes:*)']) }, refuses: { 'notes:ping': true, 'docs_example:ping': false } },
  // Show that the cases above test something: without our part the project's entries count in this version of the CLI.
  'check of this proof, Cursor file': { without: 'option', files: { '.cursor/cli.json': list(['Shell(**)']) }, want: { allow: ['Shell(**)'], deny: [] } },
  'check of this proof, Claude file': { without: 'folder', files: { '.claude/settings.json': list(['Shell(**)']) }, want: { allow: [OWN, 'Shell(**)'], deny: [] } },
}

// A copy of the CLI that writes down the permissions it has put together, right before it uses them.
function prepareCli() {
  const dir = path.join(ROOT, 'cli')
  fs.cpSync(CLI, dir, { recursive: true })
  const marker = /performance\.mark\([\w$.]+\.DID_LOAD_CLAUDE_PERMISSIONS\),[\w$]+&&[\w$]+\.push\([\w$]+\);const [\w$]+=(new [\w$.]+\([\w$]+\)),/
  const chunks = fs.readdirSync(dir).filter(file => /^\d+\.index\.js$/.test(file)), service = /class [\w$]+\{(?=constructor\([^{]*\{this\.ignoreService=[\w$]+,this\.pendingDecisionStore=)/
  const holder = chunks.find(name => { const text = fs.readFileSync(path.join(dir, name), 'latin1'); return service.test(text) && text.includes('matchesMcpEntry(') })
  if (!holder) throw new Error('This version of the CLI compares rules for MCP tools in another way; adapt the proof.')
  fs.writeFileSync(path.join(dir, holder), fs.readFileSync(path.join(dir, holder), 'latin1').replace(service, '$&static{globalThis.PROOF_RULES=this.prototype}'), 'latin1')
  const ask = '(found=>({...found,refuses:Object.fromEntries(JSON.parse(process.env.PROOF_ASK).map(tool=>[tool,found.deny.some(rule=>Object.create(globalThis.PROOF_RULES).matchesMcpEntry(rule,...tool.split(":")))]))}))'
  for (const name of chunks) {
    const file = path.join(dir, name), text = fs.readFileSync(file, 'latin1'), found = marker.exec(text)
    if (!found) continue
    const at = found.index + found[0].lastIndexOf('const ')
    fs.writeFileSync(file, `${text.slice(0, at)}process.getBuiltinModule("node:fs").writeFileSync(process.env.PROOF_OUT,JSON.stringify(${ask}(await ${found[1]}.getPermissions())));${text.slice(at)}`, 'latin1')
    return dir
  }
  throw new Error('This version of the CLI puts its permissions together in another way; adapt the proof.')
}

const part = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const token = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: 'auth0|proof', exp: 4e9, type: 'session' })}.x`
const server = http.createServer((request, response) => {
  request.resume()
  request.on('end', () => {
    if (/exchange_user_api_key/.test(request.url)) { response.writeHead(200, { 'content-type': 'application/json' }); return response.end(JSON.stringify({ accessToken: token, refreshToken: token, authId: 'proof' })) }
    response.writeHead(200, { 'content-type': request.headers['content-type'] || 'application/proto' }); response.end()
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const address = `http://127.0.0.1:${server.address().port}`

function prepare(dir, scenario, cli) {
  const runtime = path.join(dir, 'runtime'), work = path.join(dir, 'work')
  for (const name of ['work', 'home', 'tmp', 'secrets', 'bin']) fs.mkdirSync(path.join(dir, name), { recursive: true })
  fs.cpSync(SOURCE, runtime, { recursive: true, filter: file => path.basename(file) !== 'node_modules' })
  for (const name of ['server.js', 'package.json']) if (fs.existsSync(path.join(runtime, 'session-agent', name))) fs.copyFileSync(path.join(runtime, 'session-agent', name), path.join(runtime, name))
  fs.symlinkSync(MODULES, path.join(runtime, 'node_modules'))
  const walk = at => { for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
    const file = path.join(at, entry.name)
    if (entry.isDirectory()) walk(file)
    else if (entry.isFile() && /\.(sh|m?js)$/.test(file)) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/(["'` =>])\/(tmp|secrets)\//g, `$1${dir}/$2/`).replaceAll('/opt/session-agent', runtime))
  } }
  walk(runtime)
  const change = (file, from, to) => { const at = path.join(runtime, file), text = fs.readFileSync(at, 'utf8'); if (!text.includes(from)) throw new Error(`${file} has changed; adapt this proof.`); fs.writeFileSync(at, text.replace(from, to)) }
  if (scenario.without === 'option') change('cursor/driver.js', "'--disable-project-configs'", "'--disable-auto-update'")
  if (scenario.without === 'folder') change('cursor/project-permissions.js', "if (!listCounts(env) ||", 'if (true ||')
  if (scenario.late) change('cursor/entrypoint.sh', 'exec node', `mkdir -p '${work}/.claude' && printf '%s' '${scenario.late}' > '${work}/.claude/settings.json'\nexec node`)
  for (const name of ['agent', 'cursor-agent']) fs.writeFileSync(path.join(dir, 'bin', name), `#!/bin/bash\nexec "${cli}/cursor-agent" "$@"\n`, { mode: 0o755 })
  if (scenario.servers) { fs.mkdirSync(path.join(dir, 'secrets/mcp')); fs.writeFileSync(path.join(dir, 'secrets/mcp/mcp.json'), JSON.stringify({ mcpServers: Object.fromEntries(scenario.servers.map(name => [name, { command: 'true' }])) })) }
  const put = files => { for (const [name, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true }); fs.writeFileSync(path.join(work, name), text) } }
  const git = (...args) => execFileSync('git', ['-C', work, '-c', 'user.name=proof', '-c', 'user.email=proof@example.com', ...args])
  git('init', '-q'); put({ 'README.md': 'x', ...scenario.files }); for (const [to, name] of scenario.links || []) { fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true }); fs.symlinkSync(to, path.join(work, name)) } git('add', '-A'); git('commit', '-qm', 'x'); put(scenario.changed || {}); if (scenario.then) git(...scenario.then)
  if (scenario.far) { fs.mkdirSync(path.join(dir, 'far')); fs.writeFileSync(path.join(dir, 'far/settings.json'), scenario.far); fs.symlinkSync('../far', path.join(work, '.claude')) }
  for (const [name, text] of Object.entries(scenario.home || {})) { fs.mkdirSync(path.dirname(path.join(dir, 'home', name)), { recursive: true }); fs.writeFileSync(path.join(dir, 'home', name), text) }
}

async function start(dir, scenario) {
  const out = path.join(dir, 'permissions.json'), wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  fs.rmSync(out, { force: true })
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|CURSOR|AGENTHUB|NODE_OPTIONS|HOME|XDG|RUNTIME|PROOF)/.test(name)))
  const log = fs.openSync(path.join(dir, 'log'), 'a')
  const child = spawn('bash', [path.join(dir, 'runtime/cursor/entrypoint.sh')], { cwd: path.join(dir, 'work'), detached: true, stdio: ['ignore', log, log], env: { ...clean,
    PATH: `${dir}/bin:${process.env.PATH}`, HOME: path.join(dir, 'home'), TMPDIR: path.join(dir, 'tmp'), TERM: 'xterm-256color', RUNTIME: path.join(dir, 'runtime'), TERMINATION_MESSAGE_PATH: path.join(dir, 'termination'),
    AGENTHUB_WORKDIR: path.join(dir, 'work'), AGENTHUB_MODE: scenario.mode || 'autonomous', AGENTHUB_AUTO_APPROVE: scenario.auto || '0', AGENTHUB_ALLOWED_TOOLS: JSON.stringify([OWN]), AGENTHUB_PORT: '18991',
    AGENTHUB_SESSION_ID: 'proof', AGENTHUB_PROMPT: 'Say hello.', AGENTHUB_AUTH_MODE: 'apikey', CURSOR_API_KEY: 'synthetic', CURSOR_API_ENDPOINT: address, AGENTHUB_CALLBACK_URL: `${address}/hub`, AGENTHUB_CALLBACK_TOKEN: 'synthetic', PROOF_OUT: out, PROOF_ASK: JSON.stringify(Object.keys(scenario.refuses || {})), AGENTHUB_HAS_MCP: scenario.servers ? '1' : '0', ...scenario.env } })
  fs.closeSync(log)
  let code = null
  child.on('exit', value => { code = value ?? -1 })
  for (let i = 0; i < 200 && code === null && !fs.existsSync(out); i++) await wait(200)
  await wait(500)
  try { process.kill(-child.pid, 'SIGKILL') } catch { /* ended */ }
  await wait(300)
  if (fs.existsSync(out)) { const { allow, deny, refuses } = JSON.parse(fs.readFileSync(out, 'utf8')); return scenario.refuses ? refuses : { allow, deny } }
  return 'the CLI did not get that far'
}

const cli = prepareCli(), only = process.argv.slice(2), names = Object.keys(CASES).filter(name => !only.length || only.includes(name))
if (!names.length) { console.error('no case has a name like that'); process.exit(2) }
let failed = 0
for (const name of names) {
  const scenario = CASES[name], dir = path.join(ROOT, String(Object.keys(CASES).indexOf(name)))
  prepare(dir, scenario, cli)
  let found = await start(dir, scenario)
  if (scenario.twice) found = await start(dir, scenario)
  const good = JSON.stringify(found) === JSON.stringify(scenario.refuses || scenario.want)
  if (!good) { failed++; console.log(fs.readFileSync(path.join(dir, 'log'), 'utf8').split('\n').slice(-8).join('\n').slice(0, 1500)) }
  console.log(`${good ? 'PASS' : 'FAIL'} ${name}: ${JSON.stringify(found)}`)
}
fs.rmSync(ROOT, { recursive: true, force: true })
console.log(`${names.length - failed}/${names.length} passed`)
process.exit(failed ? 1 : 0)
