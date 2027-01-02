import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { prepareAgent, startMock } from '../ModelSwitchProof/fixtures.mjs'

const require = createRequire(import.meta.url)
const pty = require(join(process.env.XTERM, 'node_modules/node-pty'))
const { Terminal } = require(join(process.env.XTERM, 'node_modules/@xterm/headless'))
const agent = process.argv[2]
const mock = await startMock()
const home = mkdtempSync(join(tmpdir(), 'phone-home-'))
const work = mkdtempSync(join(tmpdir(), 'phone-work-'))
const clis = join(process.env.CLIS, 'node_modules/.bin')
const setup = prepareAgent(agent, { home, work, port: mock.port, clis })
const terminal = new Terminal({ cols: 120, rows: 32, allowProposedApi: true })
const child = pty.spawn(setup.cmd, setup.args, { cols: 120, rows: 32, cwd: work, name: 'xterm-256color',
  env: { HOME: home, TERM: 'xterm-256color', PATH: clis + ':' + process.env.PATH, ...setup.env } })
const compare = process.argv.includes('--compare')
const mirrors = compare ? [7, 45].map(rows => new Terminal({
  cols: rows === 7 ? 44 : 180, rows, allowProposedApi: true
})) : []
child.onData(data => {
  terminal.write(data)
  for (const mirror of mirrors) mirror.write(data)
})
function screen(term) {
  const b = term.buffer.active
  return Array.from({ length: term.rows }, (_, i) => b.getLine(b.viewportY + i).translateToString(true)).join('\n')
}
terminal.onData(data => child.write(data))
try {
  await wait(4000)
  const sizes = compare ? [[44, 7], [44, 24], [44, 7], [44, 24]]
    : [[40, 7], [120, 32], [44, 13], [44, 32], [120, 32]]
  for (const [index, [cols, rows]] of sizes.entries()) {
    terminal.resize(cols, rows)
    child.resize(cols, rows)
    await wait(800)
    if (index === 0) {
      child.write('unsent-draft')
      await wait(600)
    }
    const draft = /[❯›]\s*unsent-draft/
    assert.match(screen(terminal), draft)
    for (const mirror of mirrors) {
      console.log('PTY', rows, 'viewer', mirror.rows, 'draft visible', draft.test(screen(mirror)))
      if (rows === 7) assert.match(screen(mirror), draft)
    }
    console.log(agent, cols, rows, 'draft present')
  }
} finally {
  child.kill()
  mock.close()
  for (const mirror of mirrors) mirror.dispose()
  terminal.dispose()
}
