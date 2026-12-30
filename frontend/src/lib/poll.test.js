import { expect, it } from 'vitest'
import { loadProblem, pollDelay } from './poll.js'

it('waits longer with every failure in a row, up to a minute', () => {
  expect([0, 1, 2, 3, 4, 5, 50].map(pollDelay)).toEqual([5000, 5000, 10000, 20000, 40000, 60000, 60000])
})

const state = { sessions: 0, projects: 0, loaded: true, projectsLoaded: true, signedOut: false }
it.each([
  ['nothing', {}, null],
  ['the first load failed', { sessions: 1, projects: 1, loaded: false, projectsLoaded: false }, /^Your sessions could not be loaded/],
  ['one missed look', { sessions: 1, projects: 1 }, null],
  ['a second one', { sessions: 2 }, /may be out of date/],
  ['only the projects are missing', { projects: 1, projectsLoaded: false }, /^Your projects could not be loaded/],
  ['the sign-in ended', { sessions: 3, signedOut: true }, /^Your sign-in has expired/]
])('names one problem: %s', (_, change, text) => {
  const problem = loadProblem({ ...state, ...change })
  if (text) expect(problem.text).toMatch(text)
  else expect(problem).toBe(null)
})
