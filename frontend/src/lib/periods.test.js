import { expect, it } from 'vitest'
import { aggregate, calendar, grouped, preset } from './periods.js'

it('includes the current partial month and handles leap days', () => {
  const now = new Date(2024, 2, 31)
  expect(preset('last', now)).toEqual({start:'2024-02-01', end:'2024-02-29'})
  expect(preset(6, now)).toEqual({start:'2023-10-01', end:'2024-03-31'})
  expect(calendar({start:'2024-03-31', end:'2024-04-02'}, 'week')).toEqual(['2024-03-25','2024-04-01'])
})

it('counts distinct sessions, fills empty periods and joins partial weeks', () => {
  const rows = [1,2].map(turns => ({sessionId:'a', billing:'subscription', inputTokens:5, turns, bucket:'week'}))
  expect(aggregate(rows)).toMatchObject({subscriptionSessionCount:1, subscriptionTokens:10, subscriptionTurns:3})
  expect(grouped(rows, r => r.bucket, ['empty','week']).map(r => r.inputTokens)).toEqual([0,10])
})
