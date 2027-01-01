// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import RuntimeMcpNote from './RuntimeMcpNote.vue'

it('names both servers when one is called something else in the session', () => {
  const text = mount(RuntimeMcpNote, { props: { problems: [{ name: 'docs.example', reason: 'renamed', as: 'docs_example-2', other: 'docs_example' }] } }).text()
  expect(text).toContain('docs.example')
  expect(text).toContain('Called docs_example-2 in this session, because docs_example has the same name there.')
  expect(text).not.toContain('Skipped')
})
