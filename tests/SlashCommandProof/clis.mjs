// The three CLIs whose menus are read: how the pinned version is fetched, started without an account, and what its screen
// looks like. Every start gets a new home folder, a made-up key and a local stand-in for the service.
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const runtime = path.join(ROOT, 'agent-runtime')
const require = createRequire(path.join(process.env.PROOF_NODE_MODULES || path.join(runtime, 'session-agent'), 'x.js'))
const pty = require('node-pty')
const { Terminal } = require('@xterm/headless')
const { detectMenu } = createRequire(import.meta.url)(path.join(runtime, 'common/cli-menu.js'))
const { filePrompt } = await import(pathToFileURL(path.join(ROOT, 'frontend/src/lib/file-prompt.js')))

// The CLIs also read the folders above the one they work in, so somebody's own skills would be taken for commands of the CLI.
for (let folder = fs.realpathSync(os.tmpdir()); ; folder = path.dirname(folder)) {
  const own = ['.claude', '.agents', '.codex', '.cursor'].find(name => fs.existsSync(path.join(folder, name)))
  if (own) { console.error(`${path.join(folder, own)} would be read as well. Set TMPDIR to a folder outside, such as /tmp.`); process.exit(2) }
  if (folder === path.dirname(folder)) break
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const REPLY = 'STAND-IN-REPLY'
const pin = (agent, name) => new RegExp(`^ARG ${name}=(\\S+)`, 'm').exec(fs.readFileSync(path.join(runtime, agent, 'Dockerfile'), 'utf8'))[1]
const npm = (folder, name) => {
  fs.writeFileSync(path.join(folder, 'package.json'), '{}')
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--prefix', folder, name], { stdio: ['ignore', 'ignore', 'inherit'] })
}

const part = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const token = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: 'auth0|proof', exp: 4e9, type: 'session' })}.x`
const field = (number, value) => Buffer.concat([Buffer.from([number << 3 | 2, value.length]), Buffer.from(value)])

export const CLIS = {
  claude: {
    label: 'Claude Code', version: () => pin('claude', 'CLAUDE_CODE_VERSION'),
    install: (folder, version) => { npm(folder, `@anthropic-ai/claude-code@${version}`); return path.join(folder, 'node_modules/.bin/claude') },
    prepare(home, work, port) {
      const key = 'sk-ant-api03-' + 'x'.repeat(80)
      fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark',
        customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
        projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }))
      return { args: [], env: { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, DISABLE_AUTOUPDATER: '1' } }
    },
    input: term => filePrompt(term, 'Claude'), turns: true, transcripts: '.claude/projects'
  },
  codex: {
    label: 'Codex', version: () => pin('codex', 'CODEX_VERSION'),
    install: (folder, version) => { npm(folder, `@openai/codex@${version}`); return path.join(folder, 'node_modules/.bin/codex') },
    prepare(home, work, port) {
      fs.mkdirSync(path.join(home, '.codex'))
      fs.writeFileSync(path.join(home, '.codex/auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-test' }))
      fs.writeFileSync(path.join(home, '.codex/config.toml'), `check_for_update_on_startup = false
cli_auth_credentials_store = "file"
openai_base_url = "http://127.0.0.1:${port}/v1"
[projects."${work}"]
trust_level = "trusted"
`)
      return { args: ['--no-alt-screen', '--no-daemon'], env: { OPENAI_API_KEY: 'sk-test' } }
    },
    input: term => filePrompt(term, 'Codex'), turns: true, transcripts: '.codex/sessions'
  },
  cursor: {
    label: 'Cursor', version: () => pin('cursor', 'CURSOR_AGENT_VERSION'),
    install(folder, version) {
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64', archive = path.join(folder, 'cli.tgz')
      execFileSync('curl', ['-fsSL', '--retry', '5', `https://downloads.cursor.com/lab/${version}/linux/${arch}/agent-cli-package.tar.gz`, '-o', archive])
      const sum = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex')
      if (sum !== pin('cursor', `CURSOR_AGENT_SHA256_${arch === 'arm64' ? 'ARM64' : 'AMD64'}`)) throw new Error('The Cursor package has another checksum than the Dockerfile.')
      execFileSync('tar', ['-xzf', archive, '-C', folder, '--strip-components=1', '--no-same-owner'])
      fs.rmSync(archive)
      return path.join(folder, 'cursor-agent')
    },
    prepare(home, work, port) {
      fs.mkdirSync(path.join(home, '.cursor'))
      return { args: ['--trust', '--disable-auto-update'], noProxy: true, env: { CURSOR_CONFIG_DIR: path.join(home, '.cursor'), AGENT_CLI_CREDENTIAL_STORE: 'file',
        NO_OPEN_BROWSER: '1', CURSOR_API_KEY: 'synthetic', CURSOR_API_ENDPOINT: `http://127.0.0.1:${port}` } }
    },
    // No model turn is possible without an account, so whether a command changes the conversation cannot be seen.
    input(term) {
      const buffer = term.buffer.active
      for (let y = term.rows - 1; y >= 0; y--) {
        const row = buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? ''
        const text = /^ {2}→ (.*?)(?: {2,}ctrl\+c to stop)?\s*$/.exec(row)?.[1]
        if (text !== undefined) return /^(?:Plan, search, build anything|Add a follow-up)$/.test(text) ? '' : text
      }
      return null
    },
    turns: false
  }
}

const standIn = http.createServer((request, response) => {
  let body = ''
  request.on('data', chunk => { body += chunk })
  request.on('end', () => {
    const answer = (type, value) => { response.writeHead(200, { 'content-type': type }); response.end(value) }
    const stream = events => answer('text/event-stream', events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`).join(''))
    if (request.url.startsWith('/v1/messages') && /"stream":\s*true/.test(body)) return stream([
      ['message_start', { message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
      ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: REPLY } }],
      ['content_block_stop', { index: 0 }],
      ['message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }], ['message_stop', {}]])
    if (request.method === 'POST' && request.url.includes('/responses')) return stream([
      ['response.created', { response: { id: 'resp_1' } }],
      ['response.output_item.done', { output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: REPLY, annotations: [] }] } }],
      ['response.completed', { response: { id: 'resp_1', usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }]])
    const type = request.headers['content-type'] || 'application/proto'
    if (/exchange_user_api_key/.test(request.url)) return answer('application/json', JSON.stringify({ accessToken: token, refreshToken: token, authId: 'proof' }))
    if (/GetUsableModels|GetDefaultModelForCli/.test(request.url)) return answer(type, field(1, Buffer.concat([field(1, 'm'), field(3, 'm'), field(4, 'M')])))
    if (/^\/aiserver/.test(request.url)) return answer(type)
    response.writeHead(404); response.end()
  })
})

/** The CLI in a real terminal, ready for input. */
export async function open(cli, bin, { cols = 120, rows = 40 } = {}) {
  if (!standIn.listening) await new Promise(resolve => standIn.listen(0, '127.0.0.1', resolve))
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'slash-commands-')), home = path.join(folder, 'home'), work = path.join(folder, 'work')
  fs.mkdirSync(home); fs.mkdirSync(work)
  execFileSync('sh', ['-c', 'echo a > a.txt && git init -q . && git add . && git -c user.name=proof -c user.email=proof@example.com commit -qm a'], { cwd: work })
  const { args, env, noProxy } = cli.prepare(home, work, standIn.address().port)
  const term = new Terminal({ cols, rows, allowProposedApi: true })
  const child = pty.spawn(bin, args, { name: 'xterm-256color', cols, rows, cwd: work, env: { PATH: process.env.PATH, HOME: home, TERM: 'xterm-256color', COLORTERM: 'truecolor',
    LANG: 'C.UTF-8', BROWSER: 'true', ...(noProxy ? {} : { HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' }), ...env } })
  let ended = false, last = Date.now()
  child.onData(text => { term.write(text); last = Date.now() })
  // The CLI asks the terminal what it can do and waits for the answers.
  term.onData(text => { if (!ended) child.write(text) })
  child.onExit(() => { ended = true })
  const rig = {
    get ended() { return ended },
    lines: () => Array.from({ length: rows }, (_, y) => term.buffer.active.getLine(term.buffer.active.viewportY + y)?.translateToString(true) ?? ''),
    input: () => cli.input(term),
    menu: () => detectMenu(rig.lines()),
    /** A screen of the command itself is open: it says how to leave it, or the input is gone. */
    screen: () => rig.input() === null || rig.lines().some(line => /\besc to (?!interrupt)\w|\benter to (?!send|queue)\w/i.test(line)),
    write: text => { if (!ended) child.write(text) },
    async until(done, ms) { for (const end = Date.now() + ms; !ended && Date.now() < end;) { if (done()) return true; await wait(100) } return done() },
    async quiet(ms = 1200, max = 8000) { last = Date.now(); await rig.until(() => Date.now() - last > ms, max) },
    /** As the Workspace sends a message. */
    async send(text) { rig.write(`\x1b[200~${text}\x1b[201~`); await wait(150); rig.write('\r') },
    /** One turn with the stand-in. */
    async turn(text) {
      const replies = () => rig.lines().join('\n').split(REPLY).length, before = replies()
      await rig.send(text)
      await rig.until(() => replies() > before, 15000)
      await rig.quiet()
    },
    conversationsWith(text) {
      try { return execFileSync('grep', ['-rl', text, path.join(home, cli.transcripts)]).toString().trim().split('\n').sort() } catch { return [] }
    },
    async close() {
      if (!ended) child.kill('SIGKILL')
      await wait(200)
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }
  if (!await rig.until(() => rig.input() !== null, 60000)) { const screen = rig.lines().join('\n').trim(); await rig.close(); throw new Error(`${cli.label} did not get ready:\n${screen}`) }
  await rig.quiet()
  return rig
}
