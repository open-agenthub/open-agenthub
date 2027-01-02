#!/usr/bin/env node
// Writes agent-runtime/<agent>/slash-commands.json from the "/" menu of the pinned CLI. README.md says what it does.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CLIS, ROOT, open } from './clis.mjs'

const agent = process.argv[2], again = process.argv.includes('--again'), cli = CLIS[agent]
if (!cli) { console.error(`Usage: node tests/SlashCommandProof/record.mjs <${Object.keys(CLIS).join('|')}> [--again]`); process.exit(2) }
const file = path.join(ROOT, 'agent-runtime', agent, 'slash-commands.json')
const before = JSON.parse(fs.readFileSync(file, 'utf8')), version = cli.version()
const downloads = process.env.CLI_BIN ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'slash-commands-cli-'))
// "/name <hint> (old-name)   Description", the chosen row with a mark in front.
const ROW = /^\s*(?:[❯›→] )?\s*\/([a-z][a-z0-9-]*)((?: \S+)*?)\s{2,}(\S.*?)\s*$/

async function menuOf(bin) {
  const rig = await open(cli, bin, { cols: 220, rows: 50 })
  try {
    rig.write('/')
    await rig.quiet(800)
    const found = new Map()
    // To the end and around: until a hundred steps in a row have shown nothing new.
    for (let idle = 0; idle < 100; idle++) {
      for (const line of rig.lines()) {
        const row = ROW.exec(line)
        if (!row || found.has(row[1])) continue
        const hint = /^ ([<[].*[>\]])$/.exec(row[2])?.[1]
        // A state is true for this run only.
        const text = row[3].replace(/\s*\((?:currently|hint:) .*$/, '')
        found.set(row[1], { description: text[0].toUpperCase() + text.slice(1), ...(hint ? { argumentHint: hint } : {}) })
        idle = 0
      }
      rig.write('\x1b[B')
      await new Promise(resolve => setTimeout(resolve, 60))
    }
    return found
  } finally { await rig.close() }
}

/** What happens when the Workspace sends this command: its marks, or why it is not offered. */
async function tryOut(bin, name) {
  const rig = await open(cli, bin)
  try {
    if (cli.turns) await rig.turn('first-message')
    const own = rig.conversationsWith('first-message')
    await rig.send('/' + name)
    await new Promise(resolve => setTimeout(resolve, 1500))
    await rig.quiet()
    if (rig.ended) return { leftOut: 'ends the CLI' }
    // Shown above the composer with its choices.
    if (rig.menu()) return { asks: true }
    // Still typed there, as it waits for its argument, is not a screen. Other text in the input is for the person to finish.
    const input = rig.input()
    if (rig.screen() || input && !input.startsWith('/' + name)) return { terminal: true }
    if (input || !cli.turns) return {}
    await rig.turn('second-message')
    const after = rig.conversationsWith('second-message')
    return own.length && after.length && !after.includes(own[0]) ? { effect: 'new-conversation' } : {}
  } finally { await rig.close() }
}

try {
  const bin = process.env.CLI_BIN || cli.install(downloads, version)
  const shown = spawnSync(bin, ['--version'], { encoding: 'utf8' }).stdout
  if (!shown.includes(version)) throw new Error(`The Dockerfile pins ${version}, this is ${shown.trim()}.`)
  const menu = await menuOf(bin)
  if (menu.size < 20) throw new Error(`Only ${menu.size} commands were read from the menu; look at the screen before you trust that.`)
  const known = new Map(before.commands.map(command => [command.name, command]))
  const leftOut = {}, commands = []
  for (const name of [...menu.keys()].sort()) {
    const old = known.get(name)
    if (!again && !old && before.leftOut[name]) { leftOut[name] = before.leftOut[name]; continue }
    const marks = old && !again ? { effect: old.effect, terminal: old.terminal } : await tryOut(bin, name)
    // Leaving is what somebody who types these wants.
    if (marks.leftOut && !['exit', 'quit', 'logout'].includes(name)) { leftOut[name] = marks.leftOut; console.log(`left out: /${name} (${marks.leftOut})`); continue }
    const { description, argumentHint } = { ...menu.get(name), ...old }
    commands.push({ name, description, argumentHint, effect: marks.effect, terminal: marks.terminal })
    if (!old || again) console.log(`${old ? 'tried' : 'new'}: /${name}${marks.effect ? ' (another conversation)' : marks.terminal ? ' (in the terminal)' : marks.asks ? ' (asks first)' : ''}`)
  }
  for (const name of known.keys()) if (!menu.has(name)) console.log(`gone: /${name}`)
  const line = value => JSON.stringify(value)
  fs.writeFileSync(file, `{
  "cli": ${line(`${cli.label} ${version}`)},
  "commands": [
${commands.map(command => '    ' + line(command)).join(',\n')}
  ],
  "leftOut": ${JSON.stringify(leftOut, null, 4).replace(/\n}$/, '\n  }')}
}
`)
  console.log(`${path.relative(ROOT, file)}: ${commands.length} commands of ${cli.label} ${version}, ${Object.keys(leftOut).length} left out`)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  if (downloads) fs.rmSync(downloads, { recursive: true, force: true })
}
process.exit()
