import { describe, expect, it } from 'vitest'
import { EXAMPLES, fromCron, KINDS, REPEATS, ruleConflicts, rulesPrompt, scheduleWords, titleFrom, toCron, withRules } from './new-task.js'

describe('new task', () => {
  it('has four examples for every kind', () => {
    for (const kind of KINDS) expect(EXAMPLES[kind.key]).toHaveLength(4)
  })
  it('asks the person in a session and forbids in a routine, where nobody answers', () => {
    expect(rulesPrompt('browser', ['send', 'spend', 'delete'], false)).toBe('Before you send or submit anything, spend money or delete anything, stop and ask the person first, and wait for the answer.')
    expect(rulesPrompt('code', ['push'], true)).toBe('Nobody can answer you during this run. Do not push to a repository. If the task needs it, leave that step out and say so in your result.')
    expect(rulesPrompt('code', [], true)).toBe('')
    expect(withRules(' Be brief. ', 'Ask.')).toBe('Be brief.\n\nAsk.')
    expect(withRules('', '')).toBe('')
  })
  it('sees when a task asks for what a rule forbids, and stays quiet otherwise', () => {
    const all = ['send', 'spend', 'delete'], keys = (task, kind = 'research', ticked = all) => ruleConflicts(task, kind, ticked).map(c => c.key)
    expect(keys('Write the report and send it to the team.')).toEqual(['send'])
    expect(keys('Email the list to me, then delete the old files.')).toEqual(['send', 'delete'])
    expect(keys('Bericht erstellen und verschicken, alte Dateien löschen')).toEqual(['send', 'delete'])
    expect(keys('Fix it and push the branch', 'code', ['push'])).toEqual(['push'])
    expect(keys('Send the report', 'research', ['delete'])).toEqual([])
    for (const quiet of ['Compare minimum order, price and delivery time.', 'Summarise my emails.', 'Do not send anything.', 'Never delete or remove a file.', 'Check the sender', ''])
      expect(keys(quiet), quiet).toEqual([])
    for (const kind of ['browser', 'research']) for (const [, text] of EXAMPLES[kind]) expect(keys(text, kind), text).toEqual([])
  })
  it('names a task by its first words', () => {
    expect(titleFrom('Update all minor versions, run the tests. Then stop.')).toBe('Update all minor versions, run the tests')
    expect(titleFrom('- Look up example.com prices\nmore')).toBe('Look up example.com prices')
    const long = titleFrom('Document every public endpoint of the billing service that has no description yet')
    expect(long.length).toBeLessThanOrEqual(61)
    expect(long).toMatch(/^Document every public endpoint .*[a-z]…$/)
    expect(titleFrom('  ')).toBe('')
  })
  it('says a cron expression in words both ways, and leaves the others alone', () => {
    for (const { key } of REPEATS) expect(fromCron(toCron(key, '07:05'))).toEqual({ repeat: key, time: '07:05' })
    expect(toCron('* * 1-5', '06:00')).toBe('0 6 * * 1-5')
    expect(fromCron('0 9 * * 7')).toEqual({ repeat: '* * 0', time: '09:00' })
    for (const other of ['*/5 * * * *', '0 6,18 * * *', '0 25 * * *', '', '@daily']) expect(fromCron(other)).toBe(null)
    expect(toCron('* * *', '')).toBe('')
    expect(scheduleWords('0 7 * * 1')).toBe('Every Monday, 07:00')
    expect(scheduleWords('*/5 * * * *')).toBe('*/5 * * * *')
  })
})
