import { expect, it } from 'vitest'
import { finalAnswer, lastAsked, streamEntries } from './final-answer.js'

it('takes only what the agent wrote after its last tool call', () => {
  const items = [{ role: 'user', text: 'Hi', index: 4 }, { role: 'assistant', text: 'Let me look.', index: 5 }, { role: 'tool', text: 'ls', index: 6 },
    { role: 'result', text: 'a', index: 7 }, { role: 'assistant', text: 'Done.', index: 8 }, { role: 'assistant', text: 'Anything else?', index: 9 }]
  expect(finalAnswer(items)).toMatchObject({ index: 8, text: 'Done.\n\nAnything else?' })
  expect(lastAsked(items)).toBe(4)
  expect(finalAnswer(items.slice(0, 4))).toBeNull()
  expect(finalAnswer([])).toBeNull()
})

it('reads a chat stream the same way and never its thinking', () => {
  const entries = streamEntries([{ kind: 'user', text: 'Hi' }, { kind: 'assistant', blocks: [{ type: 'text', text: 'Looking' }, { type: 'tool' }] },
    { kind: 'info', text: 'x' }, { kind: 'assistant', blocks: [{ type: 'thinking', text: 'hm' }, { type: 'text', text: 'Fertig.' }] }])
  expect(finalAnswer(entries)).toMatchObject({ index: 3, text: 'Fertig.' })
})

const entries = (...list) => list.map(([role, text], index) => ({ role, text, index }))
it.each([
  ['a task that ended after the answer', [['user', 'Hi'], ['assistant', 'Done.'], ['note', 'Background task finished: build']], 1, 'Done.', 0],
  ['another agent’s message that waits', [['user', 'Hi'], ['assistant', 'Done.'], ['fleet', 'Report']], 1, 'Done.', 0],
  ['the agent’s turn about the task', [['user', 'Hi'], ['assistant', 'Done.'], ['note', 'Task'], ['tool', 'cat'], ['assistant', 'The build is green.']], 4, 'Done.\n\nThe build is green.', 0],
  ['a task that ended between two calls', [['user', 'Hi'], ['assistant', 'Let me look.'], ['tool', 'ls'], ['note', 'Task'], ['tool', 'cat'], ['assistant', 'Done.']], 5, 'Done.', 0],
  ['a summary before the rest of the answer', [['user', 'Hi'], ['tool', 'ls'], ['note', 'Earlier conversation was summarised'], ['assistant', 'Done.']], 3, 'Done.', 0]
])('neither reads nor counts what the CLI added: %s', (_, list, index, text, asked) => {
  expect(finalAnswer(entries(...list))).toMatchObject({ index, text })
  expect(finalAnswer(entries(...list)).text).not.toMatch(/Task|task|summarised|Report/)
  expect(lastAsked(entries(...list))).toBe(asked)
})

it('has no answer while only automatic lines follow the question', () => {
  expect(finalAnswer(entries(['assistant', 'Old.'], ['user', 'Hi'], ['note', 'Task'], ['fleet', 'Report']))).toBeNull()
  expect(lastAsked(entries(['note', 'Task']))).toBe(-1)
})

it('knows the notes of a chat stream', () => {
  const stream = streamEntries([{ kind: 'user', text: 'Hi' }, { kind: 'assistant', blocks: [{ type: 'text', text: 'Done.' }] }, { kind: 'notice', note: { role: 'note', text: 'Background task finished: build' } }])
  expect(stream.at(-1)).toEqual({ role: 'note', text: 'Background task finished: build', index: 2 })
  expect(finalAnswer(stream)).toMatchObject({ index: 1, text: 'Done.' })
})
