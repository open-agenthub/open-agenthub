import { describe, it, expect } from 'vitest'
import { modeLabel, phaseColor, canPause, tabLabel, PHASE_COLORS, sessionStatus, statusStyle, dayLabel, sessionLine, sessionMark } from './status.js'

describe('phaseColor', () => {
  it('maps known phases', () => {
    expect(phaseColor('Running')).toBe('var(--running)')
    expect(phaseColor('Paused')).toBe('var(--paused)')
    expect(phaseColor('Failed')).toBe('var(--danger)')
  })
  it('falls back to muted for unknown phases', () => {
    expect(phaseColor('Whatever')).toBe('var(--muted)')
    expect(phaseColor(undefined)).toBe('var(--muted)')
  })
  it('has a colour for every documented phase', () => {
    for (const p of ['Running', 'Pending', 'Scheduled', 'Succeeded', 'Failed', 'Paused'])
      expect(PHASE_COLORS[p]).toBeTruthy()
  })
})

describe('canPause', () => {
  it('allows pausing a running interactive session', () => {
    expect(canPause({ mode: 'Interactive', phase: 'Running' })).toBe(true)
    expect(canPause({ mode: 'Autonomous', phase: 'Pending' })).toBe(true)
  })
  it('rejects finished, paused or scheduled sessions', () => {
    expect(canPause({ mode: 'Interactive', phase: 'Paused' })).toBe(false)
    expect(canPause({ mode: 'Interactive', phase: 'Succeeded' })).toBe(false)
    expect(canPause({ mode: 'Scheduled', phase: 'Running' })).toBe(false)
  })
  it('handles null', () => expect(canPause(null)).toBe(false))
})

describe('tabLabel', () => {
  it('labels known kinds', () => {
    expect(tabLabel('agent')).toBe('Agent')
    expect(tabLabel('shell')).toBe('Shell')
  })
  it('passes through unknown kinds', () => expect(tabLabel('foo')).toBe('foo'))
})

import { needsYou, questionTooltip, sessionStatus, statusStyle, STATUS_STYLES } from './status.js'

describe('sessionStatus', () => {
  it('surfaces a pending question as Waiting', () =>
    expect(sessionStatus({ phase: 'Running', questionPending: true })).toBe('Your turn'))
  // #361: an open question dialog is its own status, ahead of the #343 "your turn".
  it('surfaces an open question dialog as Question open', () => {
    expect(sessionStatus({ phase: 'Running', questionOpen: true })).toBe('Question open')
    expect(sessionStatus({ phase: 'Running', questionOpen: true, questionPending: true })).toBe('Question open')
    expect(sessionStatus({ phase: 'Running', questionOpen: false, questionPending: false })).toBe('Running')
  })
  it('maps Succeeded to Done and Pending to Starting', () => {
    expect(sessionStatus({ phase: 'Succeeded' })).toBe('Done')
    expect(sessionStatus({ phase: 'Pending' })).toBe('Starting')
  })
  it('passes through other phases', () => expect(sessionStatus({ phase: 'Paused' })).toBe('Paused'))
  it('handles null', () => expect(sessionStatus(null)).toBe('Unknown'))
})

describe('question dialog helpers', () => {
  it('names the question in the tooltip, only while a dialog is open', () => {
    expect(questionTooltip({ questionOpen: true, questionTitle: 'Which database?' })).toBe('Question open: Which database?')
    expect(questionTooltip({ questionOpen: true })).toMatch(/^Question open: /)
    expect(questionTooltip({ questionOpen: false, questionTitle: 'stale', questionPending: true })).toBe('')
  })
  it('counts an open dialog and a pending reply as needing the person', () => {
    expect(needsYou({ questionOpen: true })).toBe(true)
    expect(needsYou({ questionPending: true })).toBe(true)
    expect(needsYou({ phase: 'Running' })).toBe(false)
  })
})

describe('statusStyle', () => {
  it('has styles for every display status', () => {
    for (const s of ['Running', 'Starting', 'Question open', 'Your turn', 'Scheduled', 'Paused', 'Done', 'Failed'])
      expect(STATUS_STYLES[s]).toBeTruthy()
  })
  it('falls back for unknown status', () =>
    expect(statusStyle({ phase: 'Weird' }).color).toBe('var(--muted)'))
})

describe('interruption status (#621)', () => {
  it('shows a restart in progress whatever the pod phase says', () => {
    for (const phase of ['Pending', 'Failed', 'Running'])
      expect(sessionStatus({ phase, interruption: { state: 'restarting', attempts: 1 } })).toBe('Restarting')
    expect(statusStyle({ phase: 'Pending', interruption: { state: 'restarting' } }).color).toBe('var(--warn)')
  })
  it('leaves a session given up on as Paused', () => {
    expect(sessionStatus({ phase: 'Paused', interruption: { state: 'gaveUp' } })).toBe('Paused')
  })
})

describe('sidebar mark and line (#783)', () => {
  it('names a mode in the words of New task (#872)', () => {
    expect(['Interactive', 'Autonomous', 'Scheduled', undefined].map(modeLabel)).toEqual(['Interactive', 'On its own', 'Routine', ''])
  })
  const now = new Date(2026, 5, 10, 12, 0)
  it('says what the hub knows and never more', () => {
    expect(sessionLine({ phase: 'Running', questionOpen: true }, now)).toBe('Waiting for your answer')
    expect(sessionLine({ phase: 'Running', questionPending: true }, now)).toBe('Your turn')
    expect(sessionLine({ phase: 'Running', questionPending: true, accessRole: 'Viewer' }, now)).toBe('Waiting for an answer')
    expect(sessionLine({ phase: 'Running', questionPending: true }, now, true)).toBe('Waiting for your answer')
    const viewer = { phase: 'Running', accessRole: 'Viewer', approvalPending: true }
    expect(sessionLine(viewer, now)).toBe('Waiting for owner approval')
    expect(sessionLine({ ...viewer, phase: 'Paused' }, now)).toBe('Paused')
    expect(sessionLine({ ...viewer, accessRole: 'Collaborator' }, now)).toBe('Running')
    expect(sessionLine({ phase: 'Running' }, now)).toBe('Running')
    expect(sessionLine({ phase: 'Running', agent: 'Claude' }, now)).toBe('Running')
    expect(sessionLine({ phase: 'Paused', agent: 'Claude' }, now)).toBe('Paused')
    expect(sessionLine({ phase: 'Pending' }, now)).toBe('Starting')
    expect(sessionLine({ phase: 'Scheduled' }, now)).toBe('No upcoming run')
    expect(sessionLine({ phase: 'Scheduled', nextRunAt: new Date(2026, 5, 11, 7, 0).toISOString() }, now)).toMatch(/^Next run .*0?7[:.]00/)
    expect(sessionLine({ phase: 'Succeeded', lastActivityAt: new Date(2026, 5, 10, 1, 0).toISOString() }, now)).toBe('Finished today')
    expect(sessionLine({ phase: 'Succeeded', lastActivityAt: new Date(2026, 5, 9, 23, 59).toISOString() }, now)).toBe('Finished yesterday')
  })
  it('names a date once a weekday would be ambiguous', () => {
    const line = days => sessionLine({ phase: 'Scheduled', nextRunAt: new Date(2026, 5, 10 + days, 7, 0).toISOString() }, now)
    expect(line(2)).not.toContain('12')
    expect(line(8)).toContain('18')
    expect(dayLabel(new Date(2026, 4, 1).toISOString(), now)).toMatch(/1/)
  })
  it('gives each state its own mark', () => {
    const marks = [{ phase: 'Running' }, { phase: 'Running', questionPending: true }, { phase: 'Pending' }, { phase: 'Pending', failureReason: 'x' },
      { phase: 'Failed' }, { phase: 'Failed', interruption: { state: 'restarting' } }, { phase: 'Paused' }, { phase: 'Scheduled' }, { phase: 'Succeeded' }].map(sessionMark)
    expect(marks).toEqual(['work', 'ask', 'start', 'failed', 'failed', 'start', 'rest', 'rest', 'rest'])
  })
})
