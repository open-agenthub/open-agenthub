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
async function open(list) {
  api.listSessionDecisions.mockResolvedValue(list)
  wrapper = mount(DecisionBanner, { props: { sessionId: 's1' } })
  await flushPromises()
}
const last = () => wrapper.emitted('sheet').at(-1)[0]

describe('question sheet', () => {
  it('can be set aside, and a new question opens it again', async () => {
    await open([ask('a')])
    expect(last()).toBe(true)
    await wrapper.get('[data-decision-later]').trigger('click')
    expect(last()).toBe(false)
    expect(wrapper.get('[data-decision-later]').attributes('aria-expanded')).toBe('false')
    await vi.advanceTimersByTimeAsync(5000)
    expect(last()).toBe(false)
    api.listSessionDecisions.mockResolvedValue([ask('a'), ask('b')])
    await vi.advanceTimersByTimeAsync(5000)
    expect(last()).toBe(true)
  })
  it('goes with the last answer', async () => {
    await open([ask('a')])
    api.listSessionDecisions.mockResolvedValue([ask('a', { status: 'answered' })])
    await wrapper.get('[data-decision-option="0"]').trigger('click')
    await flushPromises()
    expect(last()).toBe(false)
    expect(wrapper.find('[data-decision-sheet]').exists()).toBe(false)
  })
  it('does not take the place of the composer for someone who cannot answer', async () => {
    await open([ask('a', { canAnswer: false })])
    expect(last()).toBe(false)
    expect(wrapper.find('[data-decision-later]').exists()).toBe(false)
  })
})
