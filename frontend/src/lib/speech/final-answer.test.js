import { expect, it } from 'vitest'
import { finalAnswer, lastAsked, streamEntries } from './final-answer.js'

it('takes only what the agent wrote after its last tool call', () => {
  const items = [{ role: 'user', text: 'Hi', index: 4 }, { role: 'assistant', text: 'Let me look.', index: 5 }, { role: 'tool', text: 'ls', index: 6 },
    { role: 'result', text: 'a', index: 7 }, { role: 'assistant', text: 'Done.', index: 8 }, { role: 'assistant', text: 'Anything else?', index: 9 }]
  expect(finalAnswer(items)).toEqual({ index: 8, text: 'Done.\n\nAnything else?' })
  expect(lastAsked(items)).toBe(4)
  expect(finalAnswer(items.slice(0, 4))).toBeNull()
  expect(finalAnswer([])).toBeNull()
})

it('reads a chat stream the same way and never its thinking', () => {
  const entries = streamEntries([{ kind: 'user', text: 'Hi' }, { kind: 'assistant', blocks: [{ type: 'text', text: 'Looking' }, { type: 'tool' }] },
    { kind: 'info', text: 'x' }, { kind: 'assistant', blocks: [{ type: 'thinking', text: 'hm' }, { type: 'text', text: 'Fertig.' }] }])
  expect(finalAnswer(entries)).toEqual({ index: 3, text: 'Fertig.' })
})
