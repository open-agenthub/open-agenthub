import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { prepareAgent, startMock } from '../ModelSwitchProof/fixtures.mjs'

const agent = process.argv[2]
assert.ok(['claude', 'codex'].includes(agent))
const driver = (await import('../../agent-runtime/' + agent + '/driver.js')).default
const root = mkdtempSync(join(tmpdir(), 'startup-effort-'))
const mock = await startMock()
try {
  const home = mkdtempSync(join(root, 'home-'))
  const work = mkdtempSync(join(root, 'work-'))
  const clis = join(process.env.CLIS, 'node_modules/.bin')
  const startModel = agent === 'claude' ? 'opus' : 'gpt-6-sol'
  const setup = prepareAgent(agent, { home, work, port: mock.port, clis, startModel, customEndpoint: true })
  const prompt = 'Reply with a short greeting'
  const effort = process.argv[3] || 'high'
  const env = { HOME: home, PATH: clis + ':/usr/local/bin:/usr/bin:/bin', ...setup.env,
    AGENTHUB_MODEL_NAME: startModel, AGENTHUB_PROMPT: prompt, AGENTHUB_MODE: 'scheduled', AGENTHUB_MODEL_EFFORT: effort }
  const { args } = driver.buildCommand(env, false)
  const child = spawn(setup.cmd, args, { cwd: work, env, timeout: 30000, stdio: ['ignore', 'ignore', 'inherit'] })
  const [code] = await once(child, 'exit')
  const first = mock.requests().find(r => r.lastUserText.includes(prompt))
  console.log(agent, code, first?.model, first?.effort)
  assert.equal(first?.effort, effort)
  assert.equal(code, 0)
} finally {
  mock.close()
  rmSync(root, { recursive: true, force: true })
}
