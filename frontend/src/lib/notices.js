// What the CLI put into the conversation itself (#1000, docs/design/claude-notices.md): the hub marks such
// notes with { kind, state, body }. Here they are only gathered into rows; nothing is read from text.

const STATES = [['finished', 'finished'], ['failed', 'failed'], ['stopped', 'stopped']]

const one = (text, limit = 200) => {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim()
  return line.length > limit ? line.slice(0, limit) + '…' : line
}
const cut = (text, limit) => text.length > limit ? text.slice(0, limit) + '…' : text
// eslint-disable-next-line no-control-regex -- terminal colours in a command's output
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g
const plain = text => String(text ?? '').replace(ANSI, '').trim()
const TASK_STATES = { completed: 'finished', failed: 'failed', stopped: 'stopped', killed: 'stopped', cancelled: 'stopped', canceled: 'stopped' }

/**
 * The same notes from the events of chat mode, which reads the CLI's stream itself: the hub's
 * backend/Services/ClaudeNotices.cs in the browser. Null for an event that is not the CLI's own.
 */
export function streamNotice(event) {
  const note = (text, kind, body, state) => ({ role: 'note', text, notice: { kind, ...(state ? { state } : {}), ...(body ? { body } : {}) } })
  if (event.type === 'system' && event.subtype === 'task_notification') {
    const summary = one(event.summary, 2000)
    if (!summary) return note('Background task', 'task', '')
    const state = TASK_STATES[event.status] || null
    const known = /^(Background command|Task|Agent|Monitor event|Monitor):? "(.+)"(.*)$/.exec(summary)
    const code = /\bexit code (-?\d{1,10})\b/.exec(known?.[3] || '')
    const reason = /^\s*was (?:stopped|killed) (\S.*)$/.exec(known?.[3] || '')
    const why = state === 'finished' ? '' : code ? ` (exit code ${code[1]})` : reason ? ` (${one(reason[1])})` : ''
    const text = known && state ? `${['Background command', 'Task'].includes(known[1]) ? 'Background task' : known[1]} ${state}: ${one(known[2])}${why}`
      : known ? `${known[1]}: ${one(known[2])}` : `Background task${state ? ` ${state}` : ''}: ${one(summary)}`
    const body = [summary, event.task_id && `Task: ${one(event.task_id)}`, event.output_file && `Output: ${one(event.output_file)}`].filter(Boolean).join('\n')
    return note(text, 'task', cut(body, 2000), state)
  }
  // The session agent's copy of what the person sent is theirs, whatever it contains.
  if (event.type !== 'user' || event.agenthub_echo) return null
  const content = event.message?.content
  const text = typeof content === 'string' ? content : Array.isArray(content) && content.every(part => part?.type === 'text') ? content.map(part => part.text).join('\n') : null
  if (text === null) return null
  if (event.isSynthetic === true) {
    return text.startsWith('This session is being continued from a previous conversation')
      ? note('Earlier conversation was summarised', 'compaction', cut(plain(text), 20000)) : note('System message', 'system', cut(plain(text), 2000))
  }
  if (event.local_command_run) {
    const output = /^<local-command-std(?:out|err)>([\s\S]*)<\/local-command-std(?:out|err)>$/.exec(text.trim())
    const command = one(`/${event.local_command_run.command || ''} ${event.local_command_run.args || ''}`)
    return note(`Command: ${command}`, 'command', cut(plain(output ? output[1] : text), 2000))
  }
  return null
}

/** "4 background tasks: 3 finished, 1 failed", so that a failure is never folded away unseen. */
export function taskGroupLabel(items) {
  const parts = STATES.map(([state, word]) => [items.filter(item => item.notice.state === state).length, word])
  const known = parts.reduce((sum, [count]) => sum + count, 0)
  if (known < items.length) parts.push([items.length - known, 'other'])
  return `${items.length} background tasks: ${parts.filter(([count]) => count).map(([count, word]) => `${count} ${word}`).join(', ')}`
}

export function taskGroupState(items) {
  for (const state of ['failed', 'stopped']) if (items.some(item => item.notice.state === state)) return state
  return items.every(item => item.notice.state === 'finished') ? 'finished' : null
}

/**
 * Rows of the conversation with a command and its output as one row, and tasks reported directly one
 * after the other as { role: 'tasks', index, items, label, state }. Anything in between, an answer
 * of the agent above all, keeps them apart: there the order tells what it answered to.
 */
export function groupNotices(rows) {
  const out = []
  for (const row of rows) {
    // The CLI recorded one end of a task twice.
    if (row.notice?.repeated) continue
    const last = out.at(-1)
    const kind = row.role === 'note' ? row.notice?.kind : null
    if (kind === 'output' && last?.role === 'note' && last.notice?.kind === 'command' && !last.output) {
      out[out.length - 1] = { ...last, output: row }
    } else if (kind === 'task' && last?.role === 'tasks') last.items.push(row)
    else if (kind === 'task' && last?.role === 'note' && last.notice?.kind === 'task') {
      out[out.length - 1] = { role: 'tasks', index: last.index, items: [last, row] }
    } else out.push(row)
  }
  return out.map(row => row.role === 'tasks' ? { ...row, label: taskGroupLabel(row.items), state: taskGroupState(row.items) } : row)
}
