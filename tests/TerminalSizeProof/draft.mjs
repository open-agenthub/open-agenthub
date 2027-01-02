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
child.onData(data => terminal.write(data))
terminal.onData(data => child.write(data))
try {
  await wait(4000)
  for (const [cols, rows] of [[40, 7], [80, 24], [120, 32], [44, 13], [44, 32], [80, 24], [120, 32]]) {
    terminal.resize(cols, rows)
    child.resize(cols, rows)
    await wait(800)
    if (cols === 40) {
      child.write('unsent-draft')
      await wait(600)
    }
    const b = terminal.buffer.active
    const text = Array.from({ length: rows }, (_, i) => b.getLine(b.viewportY + i).translateToString(true)).join('\n')
    assert.match(text, /[❯›]\s*unsent-draft/, text)
    console.log(agent, cols, rows, 'draft present')
  }
} finally {
  child.kill()
  mock.close()
  terminal.dispose()
}
