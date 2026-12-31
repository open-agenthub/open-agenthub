// The agent's tool calls between two messages, folded into one line, and the step list some agents
// keep for themselves (#783, docs/design/ui-redesign.md).

const isWork = item => item.role === 'tool' || item.role === 'result'
// Tools whose result is a person's answer: the time until it is theirs, not the agent's work.
const ASKS_PERSON = /^(?:AskUserQuestion|ExitPlanMode|request_user_input|mcp__agenthub_sessions__(?:decision_request|decision_wait|secret_request))$/
// The browser tool's own confirmation (agent-runtime/browser/session.mjs). Codex wraps it as an escaped string.
const TYPED_SECRET = /\{\s*"typed":\s*"e\d+-\d+",\s*"secret":\s*"([A-Za-z0-9_.-]{1,64})",\s*"site":\s*"(https:\/\/[a-z0-9.:[\]-]{1,300})"/

/** { name, site } when this is the result of typing a secret by its name, else null. */
export function typedSecret(text) {
  const match = TYPED_SECRET.exec(String(text || '').replaceAll('\\', ''))
  return match && { name: match[1], site: match[2] }
}

// Said outside the folded steps: the person should see where a secret of theirs went without looking for it.
function typedIn(items) {
  return items.some(item => item.role === 'tool' && /browser_type$/.test(item.tool || ''))
    ? items.filter(item => item.role === 'result').map(item => typedSecret(item.text)).filter(Boolean) : []
}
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
  return rows.map(row => row.role === 'work' ? { ...row, label: workLabel(row.items, row.since), typed: typedIn(row.items) } : row)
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
function fromList(list) {
  if (!Array.isArray(list) || !list.length || list.some(step => typeof step?.status !== 'string')) return null
  return list.map(step => ({ title: String(step.content || ''), status: step.status }))
}

// The list the agent keeps for itself, or null: { done, total, current }. Read from Claude Code's
// TodoWrite and TaskCreate/TaskUpdate. The pinned Codex (0.180.0) offered no plan tool and answered
// "unsupported call: update_plan", so there is no confirmed answer to read there. A call counts only
// once its own result confirms it: Claude Code refuses TodoWrite where the tool is switched off, and counting the call
// showed "1 of 4 steps" for a list that never existed. Only a list that is known in full and was
// touched since the person last wrote counts: with the first tasks not loaded "2 of 3" would be a
// wrong number, and a list left over from an earlier request says nothing about this one.
export function agentSteps(items) {
  let steps, tasks, updates, asked, whole, fresh
  const forget = () => { steps = null; tasks = new Map(); updates = new Map(); asked = null; whole = true; fresh = false }
  forget()
  for (const item of items) {
    const text = item.text || ''
    if (item.role === 'boundary') forget()
    else if (item.role === 'user') fresh = false
    else if (item.role === 'tool') {
      if (item.tool === 'TodoWrite') asked = { list: fromList(parsed(text)?.todos) }
      else if (item.tool === 'TaskUpdate') {
        const input = parsed(text), id = String(input?.taskId ?? '')
        updates.set(id, [...(updates.get(id) || []), input])
      }
    } else if (item.role === 'result') {
      const made = /^Task #(\d+) created successfully(?:: (.*))?/.exec(text)
      const updated = /^Updated task #(\d+)/.exec(text)
      if (asked && /^Todos have been modified successfully/.test(text)) { steps = asked.list; asked = null; fresh = true }
      else if (made) {
        if (Number(made[1]) !== tasks.size + 1) whole = false
        tasks.set(made[1], { title: made[2] || '', status: 'pending' })
        steps = null; fresh = true
      } else if (updated) {
        const input = updates.get(updated[1])?.shift(), task = tasks.get(updated[1])
        if (!task || !input) whole = false
        else { if (input.status) task.status = input.status; if (input.subject) task.title = input.subject }
        steps = null; fresh = true
      }
    }
  }
  if (!fresh) return null
  const list = steps || (whole && tasks.size ? [...tasks.values()].filter(task => task.status !== 'deleted') : null)
  if (!list?.length) return null
  const done = list.filter(step => step.status === 'completed').length
  if (done === list.length) return null
  return { done, total: list.length, current: list.find(step => step.status === 'in_progress')?.title || '' }
}
