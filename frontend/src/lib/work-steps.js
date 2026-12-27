// The agent's tool calls between two messages, folded into one line, and the step list some agents
// keep for themselves (#783, docs/design/ui-redesign.md).

const isWork = item => item.role === 'tool' || item.role === 'result'
// Tools whose result is a person's answer: the time until it is theirs, not the agent's work.
const ASKS_PERSON = /^(?:AskUserQuestion|ExitPlanMode|request_user_input|mcp__agenthub_sessions__(?:decision_request|decision_wait|secret_request))$/
const time = value => { const at = value ? new Date(value).getTime() : NaN; return Number.isNaN(at) ? null : at }

// Consecutive tool calls and results become one { role: 'work', index, items, label }; everything the
// agent or the person wrote stays where it is. Prose between two calls is never folded away: it is
// often the only place an agent says what it found.
export function groupWork(items) {
  const rows = []
  let previous = null
  for (const item of items) {
    const last = rows.at(-1)
    if (!isWork(item)) rows.push(item)
    else if (last?.role === 'work') last.items.push(item)
    else rows.push({ role: 'work', index: item.index, items: [item], since: previous?.at || null })
    previous = item
  }
  return rows.map(row => row.role === 'work' ? { ...row, label: workLabel(row.items, row.since) } : row)
}

// "Worked for 4 min" from the message times, from the message before the first call to the last
// result. "3 steps" when a time is missing: a duration over part of the work would read as all of it.
export function workLabel(items, since) {
  const steps = items.filter(item => item.role === 'tool').length || items.length
  const count = `${steps} step${steps === 1 ? '' : 's'}`
  const start = time(since) ?? time(items[0]?.at)
  if (start === null || items.length < 2 && !since || items.some(item => time(item.at) === null)) return count
  let spent = 0
  let before = start
  let asked = false
  for (const item of items) {
    const at = time(item.at)
    if (at < before) return count
    if (!(asked && item.role === 'result')) spent += at - before
    if (item.role === 'tool') asked = ASKS_PERSON.test(item.tool || '')
    before = at
  }
  return `Worked for ${duration(spent)}`
}

function duration(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`
}

function parsed(text) {
  // A long input is cut by the hub (NativeTranscript.MaxToolChars) and is then no JSON any more.
  try { return JSON.parse(text) } catch { return null }
}
function fromList(list, title) {
  if (!Array.isArray(list) || !list.length || list.some(step => typeof step?.status !== 'string')) return null
  return list.map(step => ({ title: String(step[title] || ''), status: step.status }))
}

// The list the agent keeps for itself, or null: { done, total, current }. Read from Claude Code's
// TodoWrite and TaskCreate/TaskUpdate and Codex's update_plan. Only a list that is known in full and
// was touched since the person last wrote counts: with the first tasks not loaded "2 of 3" would be
// a wrong number, and a list left over from an earlier request says nothing about this one.
export function agentSteps(items) {
  let steps = null
  let tasks = new Map()
  let creating = 0
  let whole = true
  let fresh = false
  for (const item of items) {
    if (item.role === 'boundary') { steps = null; tasks = new Map(); creating = 0; whole = true; fresh = false }
    else if (item.role === 'user') fresh = false
    else if (item.role === 'result') {
      const made = creating ? /^Task #(\d+) created successfully: (.*)/.exec(item.text || '') : null
      if (!made) continue
      creating -= 1
      if (Number(made[1]) !== tasks.size + 1) whole = false
      tasks.set(made[1], { title: made[2], status: 'pending' })
      fresh = true
      steps = null
    } else if (item.role === 'tool') {
      const input = /^(?:TodoWrite|update_plan|TaskCreate|TaskUpdate)$/.test(item.tool || '') ? parsed(item.text) : undefined
      if (input === undefined) continue
      if (item.tool === 'TaskCreate') { creating += 1; continue }
      fresh = true
      if (item.tool === 'TaskUpdate') {
        const task = tasks.get(String(input?.taskId ?? ''))
        if (!task) { whole = false; continue }
        if (input.status) task.status = input.status
        if (input.subject) task.title = input.subject
        steps = null
      } else steps = item.tool === 'TodoWrite' ? fromList(input?.todos, 'content') : fromList(input?.plan, 'step')
    }
  }
  if (!fresh) return null
  const list = steps || (whole && tasks.size ? [...tasks.values()].filter(task => task.status !== 'deleted') : null)
  if (!list?.length) return null
  const done = list.filter(step => step.status === 'completed').length
  if (done === list.length) return null
  return { done, total: list.length, current: list.find(step => step.status === 'in_progress')?.title || '' }
}
