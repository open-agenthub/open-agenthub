// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import SessionList from './SessionList.vue'
import SessionsView from './SessionsView.vue'
import SessionWorkspace from './SessionWorkspace.vue'
import SessionStartupFailure from './SessionStartupFailure.vue'
import TerminalView from './TerminalView.vue'

vi.mock('../api.js', async importOriginal => {
  const actual = await importOriginal()
  return {
    ...actual,
    api: {
      ...actual.api,
      sessionFileCapabilities: vi.fn().mockResolvedValue({ limits: { presentationPollMilliseconds: 60_000 } }),
      listSessionFiles: vi.fn().mockResolvedValue([]),
      getFilePresentation: vi.fn().mockResolvedValue(null),
      getConversation: vi.fn().mockResolvedValue({ source: 'scrollback', entries: [], text: '', nextOffset: 0, length: 0 }),
      listPermissions: vi.fn().mockResolvedValue([]),
      listSessionMessages: vi.fn().mockResolvedValue([]),
      listProviderAccounts: vi.fn().mockResolvedValue({})
    }
  }
})

const failureReason = 'clone: Branch main does not exist in <repo>. The default branch is trunk.\n  Edit the session repositories.'
const session = { id: 'failed', title: 'Failed clone', phase: 'Failed', mode: 'Interactive', failureReason, repos: [], browser: { phase: 'Stopped' } }

afterEach(() => vi.unstubAllGlobals())

it.each([SessionList, SessionsView])('keeps only a short marker in session lists', component => {
  const wrapper = mount(component, { props: { sessions: [session], projects: [] } })
  expect(wrapper.text()).toContain('Failed')
  expect(wrapper.get('[data-session-failure-marker]').text()).toMatch(/open for details$/)
  expect(wrapper.text()).not.toContain('Cannot start')
  expect(wrapper.text()).not.toContain('does not exist')
  expect(wrapper.find('[data-session-failure]').exists()).toBe(false)
  wrapper.unmount()
})

it.each([SessionList, SessionsView])('does not call a session failed whose pod still tries to start', component => {
  const wrapper = mount(component, { props: { sessions: [{ ...session, phase: 'Pending', failureReason: 'The image cannot be pulled.' }], projects: [] } })
  expect(wrapper.get('[data-session-failure-marker]').text()).toMatch(/^Cannot start/)
  wrapper.unmount()
})

// #684: not a panel above the conversation any more, but an entry of the ⚠ problems indicator
// that the stopped notice points to.
it('shows the full startup failure as escaped, line-preserving text in the problems indicator', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })))
  const wrapper = mount(TerminalView, { props: { session: { ...session, accessRole: 'Owner' } }, attachTo: document.body,
    global: { stubs: { TerminalPane: true, ShareSessionDialog: true, ContinueLocallyDialog: true } } })
  await flushPromises()
  expect(wrapper.find('.terminal-stack [data-session-failure]').exists()).toBe(false)
  const problems = wrapper.get('[data-session-problems]')
  expect(problems.get('button').attributes('aria-label')).toBe('1 session problem')
  const text = problems.get('[data-startup-failure-problem] [data-session-failure]')
  expect(text.element.tagName).toBe('PRE')
  expect(text.element.textContent).toBe(failureReason)
  expect(wrapper.find('repo').exists()).toBe(false)
  expect(problems.get('[data-session-menu-panel]').isVisible()).toBe(false)
  expect(problems.get('[data-startup-failure-problem] strong').text()).toBe('Session has failed')
  await wrapper.get('[data-stopped-failure-details]').trigger('click')
  await flushPromises()
  expect(problems.get('[data-session-menu-panel]').isVisible()).toBe(true)
  wrapper.unmount()
})

it('copies the full startup failure', async () => {
  const writeText = vi.fn().mockResolvedValue()
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const wrapper = mount(SessionStartupFailure, { props: { reason: failureReason, compact: true } })
  await wrapper.get('[data-session-failure-copy]').trigger('click')
  await flushPromises()
  expect(writeText).toHaveBeenCalledWith(failureReason)
  expect(wrapper.get('[data-session-failure-copy]').text()).toBe('Copied')
  wrapper.unmount()
})

it('says how to copy by hand when the clipboard is refused', async () => {
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
  const wrapper = mount(SessionStartupFailure, { props: { reason: failureReason } })
  await wrapper.get('[data-session-failure-copy]').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('Select the text to copy it')
  wrapper.unmount()
})

it('renders no failure panel above the conversation, failed or not', () => {
  for (const reason of [failureReason, null]) {
    const wrapper = mount(SessionWorkspace, { props: { session: { ...session, failureReason: reason } }, slots: { default: '<div></div>' } })
    expect(wrapper.find('[data-session-failure]').exists()).toBe(false)
    wrapper.unmount()
  }
})
