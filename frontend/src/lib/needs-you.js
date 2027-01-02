// The "Needs you" inbox (#613, docs/needs-you-inbox.md): everything any agent is waiting on a
// person for, across all sessions, in one list. Decision requests and tool approvals come from
// GET /api/needs-you; CLI questions, agents waiting for a reply and failed sessions are flags on the
// session list the app already polls, so they are derived here instead of being listed twice.

import { needsFiles, WAITING_FOR_FILES } from './status.js'

const URGENCY_RANK = { high: 0, normal: 1, low: 2 }
const KIND_RANK = { files: 2, approval: 0, upload: 0, decision: 1, question: 2, failure: 3, waiting: 4 }

function sessionTitle(sessions, id, fallback) {
  return sessions.find(s => s.id === id)?.title || fallback || id
}

/**
 * The inbox items, most pressing first: high urgency, then the kinds that block an agent right
 * now (an approval stops a tool call mid-turn), then the one waiting longest.
 */
export function inboxItems({ sessions = [], decisions = [], approvals = [], uploads = [] } = {}) {
  const items = []
  const covered = new Set()
  for (const upload of uploads) {
    covered.add(upload.sessionId)
    items.push({ ...upload, key: `upload:${upload.id}`, kind: 'upload', urgency: 'high',
      canAnswer: true, sessionTitle: sessionTitle(sessions, upload.sessionId) })
  }
  for (const d of decisions) {
    covered.add(d.sessionId)
    items.push({
      key: `decision:${d.id}`, kind: 'decision', id: d.id, sessionId: d.sessionId,
      sessionTitle: d.sessionTitle || sessionTitle(sessions, d.sessionId), createdAt: d.createdAt,
      urgency: d.urgency || 'normal', canAnswer: Boolean(d.canAnswer), question: d.question,
      options: d.options || [], allowText: Boolean(d.allowText), context: d.context || '', deadlineAt: d.deadlineAt || null
    })
  }
  for (const a of approvals) {
    covered.add(a.sessionId)
    items.push({
      key: `approval:${a.id}`, kind: 'approval', id: a.id, sessionId: a.sessionId,
      sessionTitle: a.sessionTitle || sessionTitle(sessions, a.sessionId), createdAt: a.createdAt,
      urgency: 'high', canAnswer: Boolean(a.canAnswer), tool: a.tool, descriptor: a.descriptor, summary: a.summary || ''
    })
  }
  for (const s of sessions) {
    // A viewer can neither answer nor reply; the session is not theirs to unblock.
    if (s.accessRole === 'Viewer') continue
    const base = { sessionId: s.id, sessionTitle: s.title || s.id, canAnswer: true, urgency: 'normal' }
    if (needsFiles(s)) {
      items.push({ ...base, key: 'files:' + s.id, kind: 'files', question: WAITING_FOR_FILES, createdAt: s.createdAt || null })
    } else if (s.questionOpen) {
      items.push({ ...base, key: `question:${s.id}`, kind: 'question', question: s.questionTitle || '', createdAt: s.lastActivityAt || null })
    } else if (s.phase === 'Failed') {
      items.push({ ...base, key: `failure:${s.id}`, kind: 'failure', reason: s.failureReason || '', createdAt: s.lastActivityAt || null })
    } else if (s.questionPending && !covered.has(s.id)) {
      // The flag is also set by a decision or an approval, which are listed with their content.
      items.push({ ...base, key: `waiting:${s.id}`, kind: 'waiting', createdAt: s.lastActivityAt || null })
    }
  }
  // Whose session it is, for one shared with the person: they answer on someone else's behalf.
  for (const item of items) {
    const session = sessions.find(s => s.id === item.sessionId)
    if (session?.accessRole && session.accessRole !== 'Owner') item.sharedBy = session.sharedBy || ''
  }
  const time = item => (item.createdAt ? Date.parse(item.createdAt) : Number.MAX_SAFE_INTEGER)
  return items.sort((a, b) =>
    (URGENCY_RANK[a.urgency] ?? 1) - (URGENCY_RANK[b.urgency] ?? 1)
    || KIND_RANK[a.kind] - KIND_RANK[b.kind]
    || time(a) - time(b))
}

/** "just now", "4 min", "2 h", "3 d": how long the item has been waiting. */
export function age(iso, now = Date.now()) {
  if (!iso) return ''
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (seconds < 60) return 'just now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h`
  return `${Math.floor(seconds / 86_400)} d`
}

/** "closes in 40 min" / "closed": the decision's deadline as the person sees it. */
export function deadlineLabel(iso, now = Date.now()) {
  if (!iso) return ''
  const left = Date.parse(iso) - now
  if (left <= 0) return 'deadline passed'
  return `closes in ${age(new Date(now - left).toISOString(), now)}`
}

/** The keyboard map of the inbox; also printed as the hint under it. */
export function inboxKey(event, item) {
  if (event.metaKey || event.ctrlKey || event.altKey) return null
  const key = event.key
  if (key === 'j' || key === 'ArrowDown') return { move: 1 }
  if (key === 'k' || key === 'ArrowUp') return { move: -1 }
  if (key === 'o' || key === 'Enter') return { open: true }
  if (!item?.canAnswer) return null
  if (item.kind === 'approval') {
    if (key === 'a') return { approval: 'allow' }
    if (key === 'A') return { approval: 'allowAlways' }
    if (key === 'd') return { approval: 'deny' }
  }
  if (item.kind === 'decision') {
    const n = Number(key)
    if (Number.isInteger(n) && n >= 1 && n <= item.options.length) return { option: n - 1 }
    if (key === 't' && item.allowText) return { text: true }
  }
  return null
}
