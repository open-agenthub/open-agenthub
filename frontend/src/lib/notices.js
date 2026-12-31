// What the CLI put into the conversation itself (#1000, docs/design/claude-notices.md): the hub marks such
// notes with { kind, state, body }. Here they are only gathered into rows; nothing is read from text.

const STATES = [['finished', 'finished'], ['failed', 'failed'], ['stopped', 'stopped']]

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
