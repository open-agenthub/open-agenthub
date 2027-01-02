// Control messages occupy their own WebSocket frame; PTY output, including JSON printed by
// tools, otherwise keeps its existing terminal path. Subscribe explicitly for older runtimes.
export function parseActivityFrame(data) {
  if (typeof data !== 'string' || !data.startsWith('{')) return null
  try {
    const frame = JSON.parse(data)
    return frame?.type === 'agenthub' && frame.subtype === 'activity' &&
      ['working', 'waiting', 'idle', 'unknown'].includes(frame.state) &&
      ['hooks', 'output'].includes(frame.source)
      ? { state: frame.state, source: frame.source,
          ...(frame.effortDropped === true ? { effortDropped: true } : {}),
          ...(frame.effort === null || ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(frame.effort)
            ? { effort: frame.effort } : {}),
          ...(typeof frame.ready === 'boolean' ? { ready: frame.ready } : {}),
          ...(Number.isInteger(frame.guard) ? { guard: frame.guard } : {}),
          ...(['approval', 'answer'].includes(frame.reason) ? { reason: frame.reason } : {}),
          ...(frame.reason === 'answer' && Array.isArray(frame.questions) ? { questions: questionsOf(frame.questions) } : {}),
          ...(frame.reason === 'approval' && approvalOf(frame.approval) ? { approval: approvalOf(frame.approval) } : {}),
          ...(frame.reason === 'approval' && frame.hubAway === true ? { hubAway: true } : {}),
          ...(Array.isArray(frame.approvals) ? { approvals: frame.approvals.slice(0, 8).map(approvalOf).filter(entry => entry?.id) } : {}),
          ...(stalledOf(frame.stalled) ? { stalled: stalledOf(frame.stalled) } : {}) }
      : null
  } catch { return null }
}

// A turn without progress for this long (#562, docs/stalled-turns.md); the runtime sends it only
// once its notice threshold has passed.
function stalledOf(value) {
  if (!value || !Number.isInteger(value.minutes) || value.minutes < 0) return null
  return { minutes: value.minutes, reason: value.reason === 'reconnecting' ? 'reconnecting' : 'no_progress' }
}

// The open question tool's questions as the runtime relays them from the tool's input (#343).
// Only strings get through: they end up as text in the notice, never as markup.
function questionsOf(list) {
  const text = value => typeof value === 'string' ? value : ''
  return list.slice(0, 8).filter(entry => entry && text(entry.question).trim()).map(entry => ({
    header: text(entry.header), question: text(entry.question), multiSelect: entry.multiSelect === true,
    options: (Array.isArray(entry.options) ? entry.options : []).slice(0, 16).filter(option => text(option?.label).trim())
      .map(option => ({ label: text(option.label), description: text(option.description) }))
  }))
}

// The tool call an approval is about, as the runtime relays it from the tool's input (#835).
function approvalOf(value) {
  const text = entry => typeof entry === 'string' ? entry : ''
  if (!value || !text(value.tool).trim()) return null
  const given = Array.isArray(value.more) ? value.more : []
  // A value without a name is still a value of the call; one that is no text is left out, and then it is not all.
  const more = given.filter(entry => typeof entry?.name === 'string' && typeof entry.value === 'string')
  return { ...(text(value.id) ? { id: value.id } : {}), tool: value.tool, description: text(value.description), detail: text(value.detail),
    ...(more.length ? { more: more.map(({ name, value }) => ({ name, value })) } : {}), ...(value.complete === true && value.truncated !== true && more.length === given.length ? { complete: true } : {}),
    ...(value.truncated === true ? { truncated: true } : {}) }
}

// What the runtime did with an input message that carried a guard (#1032): false when a dialog was open.
export function parseInputFrame(data) {
  if (typeof data !== 'string' || !data.startsWith('{')) return null
  try {
    const frame = JSON.parse(data)
    return frame?.type === 'agenthub' && frame.subtype === 'input' && typeof frame.accepted === 'boolean' ? { accepted: frame.accepted } : null
  } catch { return null }
}

export function parsePersistenceFrame(data) {
  if (typeof data !== 'string' || !data.startsWith('{')) return null
  try {
    const frame = JSON.parse(data)
    return frame?.type === 'agenthub' && frame.subtype === 'persistence' &&
      typeof frame.withheld === 'boolean' ? { withheld: frame.withheld, ...(frame.historyGap === true ? { historyGap: true } : {}) } : null
  } catch { return null }
}

// A context-clear handover the runtime could not deliver yet (#336): the fresh conversation would
// otherwise start without it and nothing outside the terminal would say so.
export function parseHandoverFrame(data) {
  if (typeof data !== 'string' || !data.startsWith('{')) return null
  try {
    const frame = JSON.parse(data)
    if (frame?.type !== 'agenthub' || frame.subtype !== 'handover' || typeof frame.failed !== 'boolean') return null
    if (!frame.failed) return { failed: false }
    const text = value => typeof value === 'string' ? value.slice(0, 200) : ''
    return { failed: true, reason: text(frame.reason), next: text(frame.next) }
  } catch { return null }
}
