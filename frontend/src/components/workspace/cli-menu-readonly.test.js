// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import CliMenuNotice from './CliMenuNotice.vue'

const question = { kind: 'question', questions: [{ question: 'Which branch?', options: [{ label: 'main' }] }] }

describe('CLI question notice for someone who may not answer', () => {
  it('tells a Viewer that someone with write access answers, not to answer in the terminal', () => {
    const viewer = mount(CliMenuNotice, { props: { menu: question, canAnswer: false, readonly: true } })
    expect(viewer.get('.cli-menu-hint').text()).toContain('Waiting for someone with write access to answer.')
    expect(viewer.text()).not.toContain('Answer it in the agent terminal')
    expect(viewer.find('[data-cli-cancel]').exists()).toBe(false)
  })

  it('still points a writer at the terminal', () => {
    const owner = mount(CliMenuNotice, { props: { menu: question, canAnswer: true } })
    expect(owner.get('.cli-menu-hint').text()).toContain('Answer it in the agent terminal.')
  })
})
