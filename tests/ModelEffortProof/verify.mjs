import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import effort from '../../agent-runtime/common/model-effort.js'

export async function verify({ cols, rows, agent, home, screen, wait, write, step }) {
  const claude = agent === 'claude'
  const settings = path.join(home, '.claude/settings.json')
  const saved = () => fs.existsSync(settings) ? fs.readFileSync(settings) : null
  const original = saved()
  const lines = async () => screen().split('\n')
  const model = claude ? 'opus' : 'gpt-6-sol'
  const tools = {
    size: { cols, rows },
    type: async text => { write('\x1b[200~' + text + '\x1b[201~'); await wait(150); write('\r') },
    keys: write, before: lines, lines, screen: lines,
    catalog: () => ({ models: [{ id: model, label: claude ? 'Opus' : 'GPT-6-Sol',
      capabilities: { reasoningEfforts: step.efforts } }] })
  }
  if (rows < 24 || cols < 44) {
    await assert.rejects(effort.switchEffort(claude ? "Claude" : "Codex", model, step.efforts[0],
      { ...tools, type: assert.fail, keys: assert.fail }, { now: Date.now, wait }), { code: "effort_screen_small" })
    console.log("Refused before input")
    return
  }
  // Stop after opening the picker. Cleanup must see the real screen again.
  let interrupted = false
  const stop = { ...tools, screen: async () => {
    const rows = await lines()
    if (!interrupted && rows.some(line => /esc (?:to )?(cancel|back)/i.test(line))) {
      interrupted = true
      throw new Error('proof stopped after opening')
    }
    return rows
  } }
  await assert.rejects(effort.switchEffort(claude ? 'Claude' : 'Codex', model, step.efforts[0], stop,
    { now: Date.now, wait }), /proof stopped/)
  await wait(600)
  assert.doesNotMatch(screen(), /Select model|Select Model and Effort/)
  assert.match(screen(), claude ? /❯\s*$/m : /› Ask Codex/)
  assert.equal(saved()?.toString(), original?.toString())
  console.log('Interrupted picker closed and empty prompt returned')
  for (const level of step.efforts) {
    try {
      const result = await effort.switchEffort(claude ? 'Claude' : 'Codex', model, level, tools, { now: Date.now, wait })
      assert.equal(result.effort, level)
      console.log(result.confirmation)
      await wait(!claude && ["max", "ultra"].includes(level) ? 3600 : 400)
      const footer = effort.effortFrame(claude ? 'Claude' : 'Codex', await lines()).effort
      console.log('Footer', footer)
      assert.equal(footer, level)
      if (claude) assert.deepEqual(saved(), original)
    } catch (error) {
      console.error(screen())
      throw error
    }
  }
}
