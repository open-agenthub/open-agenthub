// @vitest-environment happy-dom
// The shared answer to a decision request (#795), on its own: the Inbox and the session's banner use it.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import DecisionAnswer from './DecisionAnswer.vue'

afterEach(() => { document.body.innerHTML = '' })

describe('DecisionAnswer', () => {
  const answerWith = props => mount(DecisionAnswer, { props: { options: ['Yes', 'No'], allowText: true, ...props }, attachTo: document.body })

  it('offers the options and the person\'s own words, and only options when the agent asked for that', () => {
    expect(answerWith().get('[data-decision-text]').attributes('placeholder')).toBe('Answer in your own words…')
    expect(answerWith({ allowText: false }).find('[data-decision-text]').exists()).toBe(false)
  })

  it('answers the request whose button has focus: 1–9 choose once, "t" goes to the field', async () => {
    const outer = vi.fn()
    document.body.addEventListener('keydown', outer)
    const wrapper = answerWith()
    const button = wrapper.get('[data-decision-option="0"]')
    await button.trigger('keydown', { key: '2' })
    await button.trigger('keydown', { key: '3' })
    await button.trigger('keydown', { key: 't' })
    expect(wrapper.emitted('answer')).toEqual([[{ option: 1 }]])
    expect(document.activeElement).toBe(wrapper.get('[data-decision-text]').element)
    // The list around it saw only the key this request has no use for.
    expect(outer.mock.calls.map(([event]) => event.key)).toEqual(['3'])
    document.body.removeEventListener('keydown', outer)
  })

  it('ignores a held key, and a digit on Send, which would lose the typed text', async () => {
    const wrapper = answerWith()
    await wrapper.get('[data-decision-text]').setValue('my answer')
    await wrapper.get('button[type="submit"]').trigger('keydown', { key: '1' })
    await wrapper.get('[data-decision-option="0"]').trigger('keydown', { key: '1', repeat: true })
    expect(wrapper.emitted('answer')).toBeUndefined()
    expect(wrapper.get('[data-decision-text]').element.value).toBe('my answer')
  })

  it('sends with Enter, breaks the line with Shift+Enter, and never sends blank or while composing', async () => {
    const wrapper = answerWith()
    const field = wrapper.get('[data-decision-text]')
    await field.setValue('   ')
    await field.trigger('keydown', { key: 'Enter' })
    await field.setValue('2 of them')
    await field.trigger('keydown', { key: 'Enter', shiftKey: true })
    await field.trigger('keydown', { key: 'Enter', isComposing: true })
    await field.trigger('keydown', { key: '2' })
    expect(wrapper.emitted('answer')).toBeUndefined()
    await field.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('answer')).toEqual([[{ text: '2 of them' }]])
  })

  it('keeps a paste over the limit whole, says so, and does not send it', async () => {
    const wrapper = answerWith({ question: 'Deploy?' })
    expect(wrapper.attributes('aria-label')).toBe('Answer: Deploy?')
    const field = wrapper.get('[data-decision-text]')
    await field.setValue('x'.repeat(4001))
    await field.trigger('keydown', { key: 'Enter' })
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('answer')).toBeUndefined()
    expect(field.element.value).toHaveLength(4001)
    expect(field.attributes('maxlength')).toBeUndefined()
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[role="alert"]').text()).toBe('4,001 of 4,000 characters. Shorten your answer to send it.')
    // Blanks around it do not count: the backend trims them.
    await field.setValue(` ${'x'.repeat(4000)}\n`)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    await field.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('answer')).toEqual([[{ text: 'x'.repeat(4000) }]])
  })
})
