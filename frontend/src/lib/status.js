import { sessionCapabilities } from './access.js'

// Pure helpers for session status + terminal-tab display (unit-tested).

/** Dot / badge colour per session phase (CSS custom properties). */
export const PHASE_COLORS = {
  Running: 'var(--running)',
  Pending: 'var(--accent)',
  Scheduled: 'var(--muted)',
  Succeeded: 'var(--ok)',
  Failed: 'var(--danger)',
  Paused: 'var(--paused)'
}

/** Colour for a phase, falling back to the muted colour for unknown phases. */
export function phaseColor(phase) {
  return PHASE_COLORS[phase] || 'var(--muted)'
}

/** A running/starting interactive or autonomous session can be paused. */
export function canPause(session) {
  if (!session || session.mode === 'Scheduled') return false
  return session.phase === 'Running' || session.phase === 'Pending'
}

/** A run nobody types into. */
export function isUnattended(session) {
  return ['autonomous', 'scheduled'].includes(String(session?.mode).toLowerCase())
}

/** Whether priority and interrupt can reach the agent while it works. Nobody types into an unattended run, and only
 * Claude takes a message from inside the CLI (docs/priority-messages.md). The others refuse and work on, so neither is
 * offered there. Whether Claude did take it tells the answer. */
export function canPushMessage(session) {
  return !isUnattended(session) || session?.agent === 'Claude'
}

/** Labels for the terminal tabs. */
export const TAB_LABELS = { agent: 'Agent', shell: 'Shell' }

/** Human label for a terminal tab kind. */
export function tabLabel(kind) {
  return TAB_LABELS[kind] || kind
}

/** Display status for a session row: phases mapped to the design's vocabulary, an open
 *  question dialog as "Question open" and a pending reply (#343) as "Your turn". */
export function sessionStatus(session) {
  if (!session) return 'Unknown'
  if (session.waitingForFiles) return WAITING_FOR_FILES
  if (session.questionOpen) return QUESTION_OPEN
  if (session.questionPending) return YOUR_TURN
  // The hub is bringing it back after the platform lost its pod (#621); its phase meanwhile is
  // whatever the dead or new pod says, which read as "Failed" or "Starting" for no reason of its own.
  if (session.interruption?.state === 'restarting') return RESTARTING
  return { Succeeded: 'Done', Pending: 'Starting' }[session.phase] || session.phase || 'Unknown'
}

export const WAITING_FOR_FILES = 'Waiting for files'

export function needsFiles(session) {
  const wait = session?.waitingForFiles
  return Boolean(wait && sessionCapabilities(session).canManage && !session.uploadingStartFiles &&
    (wait.readFailed || (!wait.confirming && wait.missing > 0)))
}

export const QUESTION_OPEN = 'Question open'
export const YOUR_TURN = 'Your turn'
export const RESTARTING = 'Restarting'

/** One line about an interruption (#621) for the Workspace, or '' when there is none. */
export function interruptionText(session) {
  const interruption = session?.interruption
  if (!interruption) return ''
  if (interruption.state === 'restarting') {
    return 'Restarting after an interruption: the session stopped because of a problem in the cluster, and it is being started again from its saved state' +
      (interruption.attempts > 1 ? ` (attempt ${interruption.attempts})` : '') + '.'
  }
  return interruption.reason || 'The platform lost this session\'s pod and it could not be restarted automatically.'
}

/** Whether the session waits for the person: an open question dialog or a pending reply. A
 *  viewer of a shared session cannot answer either, so it never waits on them; its row still
 *  shows the status and the status filters still find it. */
export function needsYou(session) {
  if (session?.accessRole === 'Viewer') return false
  return needsFiles(session) || Boolean(session?.questionOpen || session?.questionPending)
}

/** The tooltip over an open question dialog's marker: the question it asks (#361). */
export function questionTooltip(session) {
  if (!session?.questionOpen) return ''
  return session.questionTitle ? `Question open: ${session.questionTitle}` : 'Question open: the agent asks you to choose an answer'
}

/** The status as a person reads it. Someone who can only watch never has a turn. */
export function statusLabel(session) {
  if (session?.stoppedBy) return 'Stopped by ' + session.stoppedBy
  if (session?.scheduleState === 'missing') return 'No schedule'
  const status = sessionStatus(session)
  return status === YOUR_TURN && session.accessRole === 'Viewer' ? 'Waiting for an answer' : status
}

/** Badge foreground/background per display status. */
export const STATUS_STYLES = {
  Running:   { color: 'var(--running)', bg: 'color-mix(in srgb, var(--running) 10%, transparent)' },
  Starting:  { color: 'var(--accent)', bg: 'color-mix(in srgb, var(--accent) 10%, transparent)' },
  [RESTARTING]: { color: 'var(--warn)', bg: 'color-mix(in srgb, var(--warn) 12%, transparent)' },
  [YOUR_TURN]: { color: 'var(--warn)', bg: 'color-mix(in srgb, var(--warn) 12%, transparent)' },
  [QUESTION_OPEN]: { color: 'var(--warn)', bg: 'color-mix(in srgb, var(--warn) 12%, transparent)' },
  Scheduled: { color: 'var(--sched)', bg: 'color-mix(in srgb, var(--sched) 10%, transparent)' },
  Paused:    { color: 'var(--paused)', bg: 'color-mix(in srgb, var(--muted) 10%, transparent)' },
  Done:      { color: 'var(--ok)', bg: 'color-mix(in srgb, var(--ok) 10%, transparent)' },
  Failed:    { color: 'var(--danger)', bg: 'color-mix(in srgb, var(--danger) 10%, transparent)' }
}

export function statusStyle(session) {
  if (needsFiles(session)) return STATUS_STYLES[YOUR_TURN]
  return STATUS_STYLES[sessionStatus(session)] || { color: 'var(--muted)', bg: 'color-mix(in srgb, var(--muted) 10%, transparent)' }
}

/** Ended or scheduled sessions replace input with their saved-state notice. */
export function isSessionStopped(session) {
  return ['Paused', 'Succeeded', 'Failed', 'Stopped', 'Scheduled'].includes(session?.phase)
}

/** The shape of a session's mark (components/SessionMark.vue): wants the person, failed, starting,
 *  running, or at rest. */
export function sessionMark(session) {
  if (session?.waitingForFiles) return needsFiles(session) ? 'ask' : 'rest'
  if (session?.questionOpen || session?.questionPending) return 'ask'
  if (session?.interruption?.state === 'restarting') return 'start'
  if (session?.failureReason || session?.phase === 'Failed' || session?.scheduleState === 'missing') return 'failed'
  if (session?.phase === 'Pending') return 'start'
  return session?.phase === 'Running' ? 'work' : 'rest'
}

/** The one line under a session's name in the sidebar (#783). It says only what the hub knows:
 *  the list carries no progress or result, so none is suggested. */
export function sessionLine(session, now = new Date(), asking = false) {
  if (!session) return ''
  if (session.stoppedBy) return statusLabel(session)
  if (session.accessRole === 'Viewer' && session.phase === 'Running' && session.approvalPending === true) return 'Waiting for owner approval'
  if (session.questionOpen || asking) return 'Waiting for your answer'
  if (session.questionPending) return statusLabel(session)
  if (session.scheduleState === 'missing') return 'No schedule'
  if (session.phase === 'Scheduled') {
    const next = session.nextRunAt && new Date(session.nextRunAt)
    // The weekday alone would be ambiguous from a week ahead on; then the date replaces it.
    const near = next && next - now < 6 * 86_400_000
    return next ? `Next run ${next.toLocaleString([], { ...(near ? { weekday: 'short' } : { day: 'numeric', month: 'short' }), hour: '2-digit', minute: '2-digit' })}` : 'No upcoming run'
  }
  if (session.phase === 'Succeeded') return session.lastActivityAt ? `Finished ${dayLabel(session.lastActivityAt, now)}` : 'Finished'
  return sessionStatus(session)
}

/** How a session works, in the words of New task: with the person, on its own, or as a routine. */
export function modeLabel(mode) {
  return { Autonomous: 'On its own', Scheduled: 'Routine' }[mode] || mode || ''
}

/** The status, and for a running session the agent it runs with (#826): "Running · Claude". */
export function statusWithAgent(session) {
  const status = statusLabel(session)
  return status === 'Running' && session.agent ? `${status} · ${session.agent}` : status
}

/** "today", "yesterday", or the date. */
export function dayLabel(iso, now = new Date()) {
  const midnight = date => new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const days = Math.round((midnight(now) - midnight(new Date(iso))) / 86_400_000)
  if (days === 0) return 'today'
  if (days === 1) return 'yesterday'
  return new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short' })
}
