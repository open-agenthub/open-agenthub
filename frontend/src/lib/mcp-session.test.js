import { expect, it } from 'vitest'
import { createDraft } from './mcp-draft.js'
import { besideServers, readDocument, writeDocument } from './mcp-session.js'

const original = '{"inputs":[{"id":"k"}],  "mcpServers":{"a/b":{"url":"https://a.example/mcp","x-own":{"n":null}},"c":{"command":"npx"}}}'

it('gives the same text back when nothing was changed', () => {
  expect(writeDocument(readDocument(original), original)).toBe(original)
  expect(besideServers(original)).toEqual(['inputs'])
})
it('changes one server and keeps everything else', () => {
  const drafts = readDocument(original)
  drafts[1].form.command = 'node'
  const wanted = JSON.parse(original); wanted.mcpServers.c.command = 'node'
  expect(JSON.parse(writeDocument(drafts, original))).toEqual(wanted)
})
it('adds, removes and ends empty', () => {
  const drafts = readDocument('')
  expect(drafts).toEqual([])
  expect(writeDocument([createDraft()], '')).toBe('')
  const text = writeDocument([createDraft({ name: 'a', config: { command: 'x' } })], '')
  expect(JSON.parse(text)).toEqual({ mcpServers: { a: { command: 'x' } } })
  expect(writeDocument([], text)).toBe('')
  expect(JSON.parse(writeDocument([], original))).toEqual({ inputs: [{ id: 'k' }], mcpServers: {} })
})
it('leaves a text it cannot hold to the JSON field', () => {
  for (const text of ['{', '[]', '"a"', '{"mcpServers":[]}', '{"mcpServers":{"a":null}}', '{"mcpServers":{"a":"npx"}}']) expect(readDocument(text), text).toBeNull()
})
