import { describe, expect, it } from 'vitest'
import { toTranscriptItems } from './transcript.js'
import { agentSteps, groupWork, typedSecret, workLabel } from './work-steps.js'

const at = (minute, second = 0) => new Date(Date.UTC(2026, 11, 27, 10, minute, second)).toISOString()
const tool = (name, input = {}, when = null) => ({ role: 'tool', tool: name, text: typeof input === 'string' ? input : JSON.stringify(input), at: when })
const result = (text = '', when = null) => ({ role: 'result', text, at: when })
const user = (when = null) => ({ role: 'user', text: 'Go on', at: when })

describe('groupWork', () => {
  it('folds consecutive calls and results and leaves every message in place', () => {
    const items = [user(at(0)), tool('Bash', {}, at(1)), result('', at(4)), { role: 'assistant', text: 'Found it', at: at(4) }, tool('Edit', {}, at(5)), result('', at(5, 20))]
      .map((item, index) => ({ ...item, index }))
    const rows = groupWork(items)
    expect(rows.map(row => row.role)).toEqual(['user', 'work', 'assistant', 'work'])
    expect(rows.map(row => row.index)).toEqual([0, 1, 3, 4])
    expect(rows[1].label).toBe('Worked for 4 min')
    expect(rows[3].label).toBe('Worked for 1 min')
    expect(rows[1].items).toHaveLength(2)
  })
})

describe('a secret typed by its name', () => {
  const confirmed = JSON.stringify({ typed: 'e1-2', secret: 'shop-login', site: 'https://signin.example', submitted: true })
  it('is told with its website, for Claude and for the escaped form Codex keeps', () => {
    const codex = `Wall time: 0.4 seconds\nOutput:\n${JSON.stringify([{ type: 'text', text: confirmed }])}`
    for (const [name, text] of [['mcp__agenthub_browser__browser_type', confirmed], ['browser_type', codex]]) {
      const [row] = groupWork([tool(name, { ref: 'e1-2', secret: 'shop-login' }), result(text)])
      expect(row.typed).toEqual([{ name: 'shop-login', site: 'https://signin.example' }])
    }
  })
  it('only uses the result paired with the typing call, even when parallel calls finish out of order', () => {
    const other = JSON.stringify({ typed: 'e1-1', secret: 'other', site: 'https://other.example.com' })
    const entries = [
      { ...tool('browser_snapshot'), callId: 'snapshot_1' },
      { ...tool('browser_type'), callId: 'type_1' },
      { ...result(other), callId: 'snapshot_1' },
      { ...result(confirmed), callId: 'type_1' }
    ]
    const items = toTranscriptItems({ source: 'native', entries })
    expect(groupWork(items)[0].typed).toEqual([{ name: 'shop-login', site: 'https://signin.example' }])
    expect(groupWork(items.slice(0, 3))[0].typed).toEqual([])
    expect(groupWork([tool('browser_snapshot'), result(other), tool('browser_type'), result(confirmed)])[0].typed)
      .toEqual([{ name: 'shop-login', site: 'https://signin.example' }])
    expect(groupWork([tool('Bash'), tool('browser_type'), result(other), result(confirmed)])[0].typed).toEqual([])
    expect(groupWork([items[1], result(other)])[0].typed).toEqual([])
    expect(groupWork([tool('browser_type'), items[2]])[0].typed).toEqual([])
  })

  it('accepts a complete confirmation alone or with the recorded timing header', () => {
    const header = 'Wall time: 0.1495 seconds\nOutput:\n'
    expect(typedSecret(header + confirmed)).toEqual({ name: 'shop-login', site: 'https://signin.example' })
    const block = { type: 'text', text: confirmed }
    for (const text of ['before ' + confirmed, confirmed + ' after', ' ' + header + confirmed, header + confirmed + ' after',
      header + JSON.stringify([block, block]), header + JSON.stringify([{ ...block, text: 'page ' + confirmed }]),
      JSON.stringify({ ...JSON.parse(confirmed), extra: 'page' })]) {
      expect(typedSecret(text)).toBeNull()
    }
  })

  it('is not claimed for a refusal, a normal text or another tool', () => {
    expect(typedSecret(JSON.stringify({ error: 'browser_site_not_allowed', site: 'https://signin.example' }))).toBeNull()
    expect(typedSecret(JSON.stringify({ typed: 'e1-2', submitted: false }))).toBeNull()
    expect(groupWork([tool('Bash'), result(confirmed)])[0].typed).toEqual([])
  })
})

describe('workLabel', () => {
  it('counts steps when a time is missing', () => {
    expect(workLabel([tool('Bash'), result(), tool('Read', {}, at(1)), result()], at(0))).toBe('2 steps')
    expect(workLabel([tool('Bash')], null)).toBe('1 step')
  })
  it('counts steps when the times run backwards', () => {
    expect(workLabel([tool('Bash', {}, at(5)), result('', at(4))], at(0))).toBe('1 step')
  })
  it('does not call the time a person took to answer work', () => {
    expect(workLabel([tool('AskUserQuestion', {}, at(1)), result('Yes', at(41)), tool('Bash', {}, at(42)), result('', at(43))], at(0))).toBe('Worked for 3 min')
  })
  it('names seconds and hours', () => {
    expect(workLabel([tool('Bash', {}, at(0)), result('', at(0, 40))], at(0))).toBe('Worked for 40 s')
    expect(workLabel([tool('Bash', {}, at(0)), result('', at(95))], at(0))).toBe('Worked for 1 h 35 min')
  })
})

describe('agentSteps', () => {
  const list = (...statuses) => statuses.map((status, i) => ({ content: `Step ${i + 1}`, status }))
  const saved = 'Todos have been modified successfully. Ensure that you continue to use the todo list'
  const todo = (...statuses) => [tool('TodoWrite', { todos: list(...statuses) }), result(saved)]
  it('reads the last full list', () => {
    expect(agentSteps([user(), ...todo('in_progress', 'pending'), ...todo('completed', 'in_progress')])).toEqual({ done: 1, total: 2, current: 'Step 2' })
  })
  // The CLI's own answer where the tool is switched off, seen on the rig.
  it('shows nothing for a list the CLI refused', () => {
    const refused = result('<tool_use_error>Error: No such tool available: TodoWrite. TodoWrite is disabled for this session, in subagents as well as here.</tool_use_error>')
    expect(agentSteps([user(), tool('TodoWrite', { todos: list('completed', 'in_progress') }), refused])).toBe(null)
    expect(agentSteps([user(), tool('TodoWrite', { todos: list('completed', 'in_progress') })])).toBe(null)
    expect(agentSteps([user(), ...todo('in_progress', 'pending'), tool('TodoWrite', { todos: list('completed', 'completed') }), refused])).toEqual({ done: 0, total: 2, current: 'Step 1' })
  })
  // What the pinned Codex answers to its old plan tool.
  it('shows nothing for a plan Codex refused', () => {
    expect(agentSteps([user(), tool('update_plan', { plan: [{ step: 'Fix', status: 'in_progress' }] }), result('unsupported call: update_plan')])).toBe(null)
  })
  it('follows tasks created and updated one by one, in the order they were confirmed', () => {
    const made = [user(), tool('TaskCreate'), tool('TaskCreate'), result('Task #1 created successfully: Look'), result('Task #2 created successfully: Fix')]
    expect(agentSteps(made)).toEqual({ done: 0, total: 2, current: '' })
    const moved = [tool('TaskUpdate', { taskId: '1', status: 'completed' }), tool('TaskUpdate', { taskId: '2', status: 'in_progress' })]
    expect(agentSteps([...made, ...moved])).toEqual({ done: 0, total: 2, current: '' })
    expect(agentSteps([...made, ...moved, result('Updated task #2 status'), result('Updated task #1 status')])).toEqual({ done: 1, total: 2, current: 'Fix' })
  })
  it('says nothing about a list it does not know in full', () => {
    expect(agentSteps([tool('TaskUpdate', { taskId: '4', status: 'completed' }), result('Updated task #4 status'), tool('TaskCreate'), result('Task #9 created successfully: Late')])).toBe(null)
    expect(agentSteps([tool('TodoWrite', '{"todos":[{"content":"cut o'), result(saved)])).toBe(null)
  })
  it('says nothing without a list, once it is done, or when it belongs to an earlier request', () => {
    expect(agentSteps([user(), tool('Bash'), result('ok')])).toBe(null)
    expect(agentSteps(todo('completed', 'completed'))).toBe(null)
    expect(agentSteps([...todo('completed', 'pending'), user()])).toBe(null)
    expect(agentSteps([...todo('completed', 'pending'), { role: 'boundary' }])).toBe(null)
  })
})
