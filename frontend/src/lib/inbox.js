// What the Inbox page (#783, docs/needs-you-inbox.md) shows and where. Everything comes from the
// session list and GET /api/needs-you; nothing here guesses at progress or results.
import { inboxItems } from './needs-you.js'

const BLOCKING = new Set(['decision', 'approval', 'upload', 'question', 'files'])

/** The items an agent is stuck on: a decision, a tool approval, a question open in its CLI. */
export function blockingItems(data) { return inboxItems(data).filter(item => BLOCKING.has(item.kind)) }

/** How many the person can answer: the number on the badge and in the headline. A viewer's
 *  read-only requests are listed but not counted, since they cannot unblock them. */
export function answerCount(data) { return blockingItems(data).filter(item => item.canAnswer).length }

const ended = session => session.phase === 'Failed' || session.phase === 'Succeeded'
const isShared = session => Boolean(session.accessRole) && session.accessRole !== 'Owner'
const time = session => Date.parse(session.lastActivityAt || session.createdAt || 0) || 0
const newest = (a, b) => time(b) - time(a)

/** Sorts the sessions no question covers into the page's lists. */
export function inboxSections({ sessions = [], decisions = [], approvals = [], uploads = [] } = {}, now = new Date()) {
  const asking = new Set(blockingItems({ sessions, decisions, approvals, uploads }).map(item => item.sessionId))
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime()
  const rest = sessions.filter(session => !asking.has(session.id))
  const yourTurn = rest.filter(s => s.questionPending && !ended(s) && s.accessRole !== 'Viewer')
  // Shared sessions keep a list of their own (#428): among the person's own they were cut off by
  // the length limit, and someone invited to one session then found nothing on the page.
  const own = rest.filter(s => !isShared(s))
  const running = own.filter(s => ['Running', 'Pending'].includes(s.phase) && !yourTurn.includes(s))
  return {
    yourTurn: yourTurn.sort(newest),
    running: running.sort(newest),
    // The end of a run stamps lastActivityAt, so for an ended session it is the time it ended. The
    // exception is a pod that vanished without reporting: hence "older", not a date, for failures.
    // A failure is an ending too. Fresh ones sit here in plain sight; only old ones are folded away.
    finished: own.filter(s => ended(s) && time(s) >= yesterday).sort(newest),
    oldFailures: own.filter(s => s.phase === 'Failed' && time(s) < yesterday).sort(newest),
    shared: sessions.filter(isShared)
  }
}

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine']
// readOnly: requests listed that only somebody else can answer. "No questions" above one was untrue.
export function inboxHeadline(sessionsAsking, sessions = 0, readOnly = 0) {
  if (sessionsAsking === 1) return 'One agent needs an answer'
  if (sessionsAsking > 1) return `${WORDS[sessionsAsking] || sessionsAsking} agents need an answer`
  if (readOnly) return 'No answers needed from you'
  return sessions ? 'No questions right now' : 'Give an agent a task'
}
