import { it, expect } from 'vitest'
import { answerCount, blockingItems } from './inbox.js'
import { needsYou, sessionMark, sessionLine, statusStyle, statusWithAgent } from './status.js'

it.each([
  ['Owner', false, true], ['Owner', true, false], ['Collaborator', false, false], ['Viewer', false, false]
])('marks a missing file for %s with uploading=%s', (accessRole, uploadingStartFiles, asks) => {
  const s = { id: 's', accessRole, phase: 'Running', agent: 'Claude', uploadingStartFiles, waitingForFiles: { missing: 1 } }
  expect(statusWithAgent(s)).toBe('Waiting for files')
  expect(sessionLine(s)).toBe('Waiting for files')
  expect(sessionMark(s)).toBe(asks ? 'ask' : 'rest')
  expect(statusStyle(s).color).toBe(asks ? 'var(--warn)' : 'var(--muted)')
  expect(needsYou(s)).toBe(asks)
  expect(answerCount({ sessions: [s] })).toBe(Number(asks))
  s.waitingForFiles = { readFailed: true }
  expect(blockingItems({ sessions: [s] })).toHaveLength(Number(asks))
})
