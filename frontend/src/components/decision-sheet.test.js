// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const api = vi.hoisted(() => ({ listSessionDecisions: vi.fn(), answerDecision: vi.fn() }))
vi.mock('../api.js', () => ({ api }))
import DecisionBanner from './DecisionBanner.vue'

const ask = (id, more = {}) => ({ id, status: 'pending', question: `Question ${id}?`, options: ['Yes', 'No'], canAnswer: true, ...more })
let wrapper
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { wrapper?.unmount(); vi.useRealTimers() })
async function open(list, props = {}) {
  api.listSessionDecisions.mockResolvedValue(list)
  wrapper = mount(DecisionBanner, { props: { sessionId: 's1', ...props }, attachTo: document.body })
  await flushPromises()
}
const poll = async list => { api.listSessionDecisions.mockResolvedValue(list); await vi.advanceTimersByTimeAsync(5000) }
const last = (event = 'sheet') => wrapper.emitted(event)?.at(-1)[0]
const heading = () => document.activeElement?.closest('[data-decision-banner]')?.dataset.decisionBanner

describe('question sheet', () => {
  it('can be set aside, and a new question opens it again', async () => {
    await open([ask('a')])
    expect(last()).toBe(true)
    await wrapper.get('[data-decision-later]').trigger('click')
    expect([last(), last('done')]).toEqual([false, true])
    expect(wrapper.get('[data-decision-review]').text()).toBe('Review questionQuestion a?')
    await poll([ask('a')])
    expect(last()).toBe(false)
    await wrapper.get('[data-decision-review]').trigger('click')
    expect([last(), heading()]).toEqual([true, 'a'])
    await wrapper.get('[data-decision-later]').trigger('click')
    await poll([ask('a'), ask('b')])
    expect(last()).toBe(true)
  })
  it('names each question for a screen reader and reads a new one out', async () => {
    await open([ask('a')])
    const section = wrapper.get('[data-decision-banner="a"]')
    expect(document.getElementById(section.attributes('aria-labelledby')).textContent).toContain('Question a?')
    expect(wrapper.get('[data-decision-news]').text()).toContain('Question a?')
    await poll([ask('a'), ask('b')])
    expect(wrapper.get('[data-decision-news]').text()).toContain('Question b?')
  })
  it('does not come up over someone who is writing', async () => {
    let writing = true
    await open([], { writing: () => writing })
    await poll([ask('a')])
    expect(last()).toBe(false)
    expect(wrapper.find('[data-decision-review]').exists()).toBe(true)
    expect(wrapper.get('[data-decision-news]').text()).toContain('Question a?')
    writing = false
    await poll([ask('a'), ask('b')])
    expect(last()).toBe(true)
  })
  it('hands the focus to the next question and then back', async () => {
    await open([ask('a'), ask('b')])
    const press = async (id, rest) => {
      const button = wrapper.get(`[data-decision-banner="${id}"] [data-decision-option="0"]`)
      button.element.focus()
      api.listSessionDecisions.mockResolvedValue(rest)
      await button.trigger('click')
      await flushPromises()
    }
    await press('a', [ask('b')])
    expect(heading()).toBe('b')
    expect(wrapper.emitted('done')).toBeUndefined()
    await press('b', [])
    expect(last()).toBe(false)
    expect(last('done')).toBe(false)
  })
  it('takes no focus when a question goes that nobody was in', async () => {
    await open([ask('a'), ask('b')])
    await poll([ask('b')])
    expect(document.activeElement).toBe(document.body)
    await poll([])
    expect(wrapper.emitted('done')).toBeUndefined()
  })
  it('does not take the place of the composer for someone who cannot answer', async () => {
    await open([ask('a', { canAnswer: false })])
    expect(last()).toBe(false)
    expect(wrapper.find('[data-decision-later]').exists()).toBe(false)
    expect(wrapper.get('[data-decision-news]').text()).toBe('Waiting for the owner or a collaborator: Question a?')
    expect(wrapper.text()).not.toContain('asks you')
  })
})
