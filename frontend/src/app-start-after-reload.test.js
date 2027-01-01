// @vitest-environment happy-dom
// A reload while a task starts (#946), through the real page.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import App from './App.vue'
import { resetToasts, toasts } from './lib/toasts.js'

const mocks = vi.hoisted(() => ({ api: {}, auth: { enabled: true, isAuthenticated: true, user: 'alice', login: vi.fn(), signInAgain: vi.fn(), logout: vi.fn() } }))
vi.mock('./api.js', () => ({ api: mocks.api, auth: mocks.auth, config: { gitEnabled: false, version: 'dev', repoUrl: '' } }))
vi.mock('./auth.js', async original => ({ ...await original(), auth: mocks.auth, config: { gitEnabled: false, version: 'dev', repoUrl: '' } }))
const KEY = '0f8fad5b-d9cb-469f-a165-70867728950e'
const stubs = { SettingsView: true, AdminView: true, UsageView: true, SessionsView: true, ProjectSidebar: true, EditSessionDialog: true, DuplicateSessionDialog: true, ShareSessionDialog: true,
  SharedSessionView: true, HomeView: true, RepoPicker: true, OnboardingGuide: true, TerminalView: { props: ['session'], template: '<div data-terminal-stub>{{ session.id }}</div>' } }
let wrapper
async function reload() {
  sessionStorage.setItem('agenthub.starts.alice', JSON.stringify([{ key: KEY, at: Date.now(), routine: false }]))
  wrapper = mount(App, { global: { stubs }, attachTo: document.body })
  await flushPromises()
}
beforeEach(() => {
  vi.useFakeTimers()
  sessionStorage.clear(); localStorage.clear(); resetToasts()
  history.replaceState({}, '', '/sessions')
  const answers = { listSessions: [{ id: 'n1', title: 'Compare prices', phase: 'Running', mode: 'Interactive', repos: [] }], listProjects: [], adminAccess: { isAdmin: false }, getOnboarding: { version: 1, done: [], demoSessionIds: [] },
    saveOnboarding: null, needsYou: { decisions: [], approvals: [] }, sessionDefaults: { autoApprove: true }, getCredentialStatus: {}, listProviderAccounts: {}, getAllowedAgents: { agents: ['Claude'] }, mcpServers: [], listSecrets: [] }
  for (const [name, value] of Object.entries(answers)) mocks.api[name] = vi.fn().mockResolvedValue(value)
})
afterEach(() => { wrapper.unmount(); vi.useRealTimers() })

it('opens the session that was started', async () => {
  mocks.api.createdSession = vi.fn().mockResolvedValue({ id: 'n1', title: 'Compare prices' })
  await reload()
  expect(mocks.api.createdSession).toHaveBeenCalledWith(KEY)
  expect(wrapper.get('[data-terminal-stub]').text()).toBe('n1')
  expect(toasts.map(t => t.text)).toEqual(['“Compare prices” had started before the page was reloaded.'])
  expect(sessionStorage.length).toBe(0)
})

it('does not take the person away from a page they went to', async () => {
  let answer
  mocks.api.createdSession = vi.fn(() => new Promise(resolve => { answer = resolve }))
  await reload()
  await wrapper.get('[data-nav="usage"]').trigger('click')
  answer({ id: 'n1', title: 'Compare prices' })
  await flushPromises()
  expect(wrapper.find('[data-terminal-stub]').exists()).toBe(false)
  expect(toasts[0].text).toMatch(/It is in your list\.$/)
})

it('claims nothing when the hub has no session yet, and asks again after the next reload', async () => {
  mocks.api.createdSession = vi.fn().mockRejectedValue(Object.assign(new Error('no'), { status: 404 }))
  await reload()
  expect(toasts).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(16000)
  expect(toasts.map(t => t.text)).toEqual(['It is not known yet whether your last task was started. Starting it again in this tab is safe: it does not count twice.'])
  // It was only slow.
  wrapper.unmount(); resetToasts()
  mocks.api.createdSession = vi.fn().mockResolvedValue({ id: 'n1', title: 'Compare prices' })
  wrapper = mount(App, { global: { stubs }, attachTo: document.body })
  await flushPromises()
  expect(wrapper.get('[data-terminal-stub]').text()).toBe('n1')
})

it('a new press before the answer is the same start', async () => {
  mocks.api.createdSession = vi.fn().mockRejectedValue(Object.assign(new Error('no'), { status: 404 }))
  mocks.api.createSession = vi.fn().mockResolvedValue({ id: 'n1' })
  await reload()
  await wrapper.get('button[data-new-task]').trigger('click')
  await flushPromises()
  await wrapper.get('textarea[data-new-task]').setValue('Compare prices')
  await wrapper.get('[data-submit]').trigger('click')
  await flushPromises()
  expect(mocks.api.createSession.mock.calls[0][1].key).toBe(KEY)
  await vi.advanceTimersByTimeAsync(16000)
  expect(toasts).toHaveLength(0)
})

it('asks again when the page is looked at, and names the session without opening it', async () => {
  mocks.api.createdSession = vi.fn().mockRejectedValue(Object.assign(new Error('no'), { status: 404 }))
  await reload()
  await vi.advanceTimersByTimeAsync(16000)
  expect(toasts).toHaveLength(1)
  mocks.api.createdSession = vi.fn().mockResolvedValue({ id: 'n1', title: 'Compare prices' })
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.advanceTimersByTimeAsync(1000)
  expect(mocks.api.createdSession).toHaveBeenCalledOnce()
  expect(toasts.map(t => t.text)).toEqual(['“Compare prices” had started before the page was reloaded. It is in your list.'])
  expect(wrapper.find('[data-terminal-stub]').exists()).toBe(false)
})
