import { describe, expect, it } from 'vitest'
import {
  autoDeleteForm, autoDeletePayload, deletesIn, deletesSoon, deletesWhen, formatRemaining, fromSeconds, toSeconds
} from './expiry.js'

const T = Date.parse('2026-10-10T12:00:00Z')

describe('toSeconds / fromSeconds', () => {
  it('converts dialog values to seconds and back', () => {
    expect(toSeconds(12, 'hours')).toBe(43200)
    expect(toSeconds(3, 'days')).toBe(259200)
    expect(toSeconds(1.5, 'hours')).toBe(5400)
    expect(toSeconds(0, 'hours')).toBeNull()
    expect(toSeconds('x', 'days')).toBeNull()
    expect(toSeconds(2, 'weeks')).toBeNull()
    expect(fromSeconds(259200)).toEqual({ amount: 3, unit: 'days' })
    expect(fromSeconds(43200)).toEqual({ amount: 12, unit: 'hours' })
    // An API-made "90m" shows as 1.5 h rather than being rounded to a whole hour.
    expect(fromSeconds(5400)).toEqual({ amount: 1.5, unit: 'hours' })
    expect(fromSeconds(0)).toEqual({ amount: 24, unit: 'hours' })
  })
})

describe('autoDeleteForm / autoDeletePayload', () => {
  it('prefills from a session and defaults to off with 24 h after last activity', () => {
    expect(autoDeleteForm({ autoDeleteAfterSeconds: 172800, autoDeleteFrom: 'start' }))
      .toEqual({ enabled: true, amount: 2, unit: 'days', from: 'start' })
    expect(autoDeleteForm({})).toEqual({ enabled: false, amount: 24, unit: 'hours', from: 'lastActivity' })
    expect(autoDeleteForm({ mode: 'Scheduled' }).from).toBe('start')
    expect(autoDeleteForm(null).enabled).toBe(false)
  })

  it('sends seconds when on, and the caller-chosen "off" value when off', () => {
    expect(autoDeletePayload({ enabled: true, amount: 6, unit: 'hours', from: 'lastActivity' }))
      .toEqual({ autoDeleteAfterSeconds: 21600, autoDeleteFrom: 'lastActivity' })
    // A create omits the deadline; an edit has to say 0, which the backend reads as "switch off".
    expect(autoDeletePayload({ enabled: false, amount: 6, unit: 'hours', from: 'start' }))
      .toEqual({ autoDeleteAfterSeconds: null, autoDeleteFrom: null })
    expect(autoDeletePayload({ enabled: false }, { off: 0 }))
      .toEqual({ autoDeleteAfterSeconds: 0, autoDeleteFrom: null })
  })
})

describe('the deadline', () => {
  const at = ms => new Date(T + ms).toISOString()

  it('formats the remaining time in the largest two units', () => {
    expect(formatRemaining(at(2 * 86400e3 + 3 * 3600e3 + 7 * 60e3), T)).toBe('2 d 3 h')
    expect(formatRemaining(at(2 * 86400e3), T)).toBe('2 d')
    expect(formatRemaining(at(5 * 3600e3 + 30 * 60e3), T)).toBe('5 h 30 min')
    expect(formatRemaining(at(5 * 3600e3), T)).toBe('5 h')
    expect(formatRemaining(at(45 * 60e3), T)).toBe('45 min')
    expect(formatRemaining(at(20e3), T)).toBe('< 1 min')
    expect(formatRemaining(at(-5e3), T)).toBe('expired')
    expect(formatRemaining(null, T)).toBe('')
    expect(formatRemaining('garbage', T)).toBe('')
  })

  const HOUR = 3600e3
  it.each([
    ['3 days', 3 * 86400, 18 * HOUR],
    ['12 hours', 12 * 3600, 3 * HOUR],
    ['5 minutes', 300, 75e3],
    // A quarter would be 22 days; a day is early enough.
    ['90 days', 90 * 86400, 24 * HOUR]
  ])('is near in the last quarter, and at most a day before: %s', (_, seconds, threshold) => {
    const session = left => ({ expiresAt: at(left), autoDeleteAfterSeconds: seconds })
    expect(deletesSoon(session(seconds * 1000), T)).toBe(false)
    expect(deletesSoon(session(threshold), T)).toBe(false)
    expect(deletesSoon(session(threshold - 1000), T)).toBe(true)
    expect(deletesSoon(session(-1000), T)).toBe(true)
  })

  it('is never near without a deadline', () => {
    expect(deletesSoon({}, T)).toBe(false)
    expect(deletesSoon({ expiresAt: null, autoDeleteAfterSeconds: 300 }, T)).toBe(false)
  })

  it('says what happens, and what it is counted from', () => {
    const session = (left, seconds, from) => ({ expiresAt: at(left), autoDeleteAfterSeconds: seconds, autoDeleteFrom: from })
    expect(deletesIn(session(5.9 * HOUR), T)).toBe('Deletes in 5 h')
    expect(deletesIn(session(20e3), T)).toBe('Deletes in less than 1 min')
    expect(deletesIn(session(-5e3), T)).toBe('Deletes in a moment')
    expect(deletesIn({}, T)).toBe('')
    expect(deletesWhen(session(71.5 * HOUR, 3 * 86400, 'lastActivity'), T)).toBe('Deletes in 2 d 23 h (3 days after the last activity)')
    expect(deletesWhen(session(HOUR, 86400, 'start'), T)).toBe('Deletes in 1 h (1 day after the start)')
    expect(deletesWhen(session(60e3, 300, 'lastActivity'), T)).toBe('Deletes in 1 min (5 minutes after the last activity)')
    expect(deletesWhen({}, T)).toBe('')
  })
})
