// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import RuntimeMcpNote from './RuntimeMcpNote.vue'

it('says what was not used and which server asks for a value (#1111)', () => {
  const text = mount(RuntimeMcpNote, { props: { problems: [{ name: 'inputs', reason: 'beside' }, { name: 'issues', reason: 'input' }] } }).text()
  expect(text).toMatch(/inputs\s*— Not used\. Only the servers under mcpServers are taken/)
  expect(text).toMatch(/issues\s*— Skipped\. It needs a value from “inputs”/)
})

it('names both servers when one is called something else in the session', () => {
  const text = mount(RuntimeMcpNote, { props: { problems: [{ name: 'docs.example', reason: 'renamed', as: 'docs_example-2', other: 'docs_example' }] } }).text()
  expect(text).toContain('docs.example')
  expect(text).toContain('Called docs_example-2 in this session, because docs_example has the same name there.')
  expect(text).not.toContain('Skipped')
})
