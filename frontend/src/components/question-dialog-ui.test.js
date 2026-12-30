// @vitest-environment happy-dom
import { ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import SessionList from './SessionList.vue'
import SessionsView from './SessionsView.vue'
import HomeView from './HomeView.vue'
import TerminalView from './TerminalView.vue'
import { statusWithAgent } from '../lib/status.js'

enableAutoUnmount(afterEach)
vi.mock('../api.js', () => ({
  api: { usageSummary: vi.fn().mockResolvedValue(null), usageSessions: vi.fn().mockResolvedValue([]), getCredentialStatus: vi.fn().mockResolvedValue({}) },
  config: { gitEnabled: false }
}))

// #361: an open question dialog is its own state. questionPending keeps the #343 meaning "your
// turn" and its blinking dot; only questionOpen draws the question marker and "Question open".
const base = { phase: 'Running', mode: 'Interactive', agent: 'Codex', accessRole: 'Owner' }
const asking = { ...base, id: 'q', title: 'Asks', questionOpen: true, questionTitle: 'Which database should the migration target?' }
const yourTurn = { ...base, id: 'p', title: 'Your turn', questionPending: true }
const idle = { ...base, id: 'i', title: 'Idle' }

describe('open question dialog', () => {
  it('shows no running dot next to "Waiting for your answer" when the agent asked through the hub (#826)', () => {
    const wrapper = mount(SessionList, { props: { sessions: [idle] }, global: { provide: { sessionsAsking: ref(new Set(['i'])) } } })
    expect(wrapper.find('[data-session-line]').text()).toBe('Waiting for your answer')
    expect(wrapper.find('[data-session-mark]').attributes('data-session-mark')).toBe('ask')
  })

  it('marks the sidebar row with the question as tooltip, apart from a pending reply', () => {
    const wrapper = mount(SessionList, { props: { sessions: [asking, yourTurn, idle] } })
    const marker = wrapper.findAll('[data-session-question]')
    expect(marker).toHaveLength(1)
    expect(wrapper.find('[data-session-row="q"] [data-session-question]').attributes('title'))
      .toBe('Question open: Which database should the migration target?')
    expect(wrapper.find('[data-session-row="q"] [data-session-line]').text()).toBe('Waiting for your answer')
    expect(wrapper.find('[data-session-row="p"] [data-session-mark]').attributes('data-session-mark')).toBe('ask')
    expect(wrapper.find('[data-session-row="p"] [data-session-line]').text()).toBe('Your turn')
    expect(wrapper.find('[data-session-row="i"] [data-session-mark]').attributes('data-session-mark')).toBe('work')
    expect(wrapper.find('[data-session-row="i"] [data-session-line]').text()).toBe('Running')
  })

  it('drops the marker once the dialog is answered', async () => {
    const wrapper = mount(SessionList, { props: { sessions: [asking] } })
    await wrapper.setProps({ sessions: [{ ...asking, questionOpen: false, questionTitle: null }] })
    expect(wrapper.find('[data-session-question]').exists()).toBe(false)
    expect(wrapper.find('[data-session-line]').text()).toBe('Running')
  })

  it('says "Question open" in the session status, with the question as tooltip', () => {
    const wrapper = mount(TerminalView, { props: { session: asking }, global: { stubs: { TerminalPane: true, ShareSessionDialog: true } } })
    const status = wrapper.find('[data-session-status]')
    expect(status.text()).toBe('Question open')
    expect(status.attributes('title')).toBe('Question open: Which database should the migration target?')
  })

  it('filters and counts open questions on the sessions page', async () => {
    const wrapper = mount(SessionsView, { props: { sessions: [asking, yourTurn, idle], projects: [] } })
    expect(wrapper.text()).toContain('2 your turn')
    await wrapper.findAll('.chip.filter').find(chip => chip.text() === 'Question open').trigger('click')
    expect(wrapper.findAll('.row-title').map(title => title.text())).toEqual(['Asks'])
    // The count and the filter of the same name find the same sessions.
    await wrapper.findAll('.chip.filter').find(chip => chip.text() === 'Your turn').trigger('click')
    expect(wrapper.findAll('.row-title').map(title => title.text())).toEqual(['Asks', 'Your turn'])
  })

  it('says so too on the sessions page when the agent asked through the hub', async () => {
    const wrapper = mount(SessionsView, { props: { sessions: [yourTurn, idle], projects: [] }, global: { provide: { sessionsAsking: ref(new Set(['i'])) } } })
    expect(wrapper.text()).toContain('2 your turn')
    expect(wrapper.get('[data-session-item="i"] .st').text()).toBe('Question open')
    await wrapper.findAll('.chip.filter').find(chip => chip.text() === 'Question open').trigger('click')
    expect(wrapper.findAll('.row-title').map(title => title.text())).toEqual(['Idle'])
    await wrapper.findAll('.chip.filter').find(chip => chip.text() === 'Running').trigger('click')
    expect(wrapper.findAll('.row-title')).toHaveLength(0)
  })

  it('never tells a viewer that it is their turn', () => {
    const wrapper = mount(SessionsView, { props: { sessions: [{ ...yourTurn, accessRole: 'Viewer' }], projects: [] } })
    expect(wrapper.get('.st').text()).toBe('Waiting for an answer')
    expect(wrapper.get('.sub').text()).not.toContain('your turn')
    expect(statusWithAgent({ ...yourTurn, accessRole: 'Viewer' })).toBe('Waiting for an answer')
  })

  it('lists an open question under NEEDS YOU with its question', async () => {
    const wrapper = mount(HomeView, { props: { sessions: [asking, idle] } })
    await flushPromises()
    const item = wrapper.get('[data-inbox-item="question:' + asking.id + '"]')
    expect(item.get('[data-inbox-open]').text()).toBe('Asks')
    expect(item.get('.question').text()).toBe('Which database should the migration target?')
  })
})
