// @vitest-environment happy-dom
// What the app shows while the hub does not answer, and how often it asks again (#906).
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import App from './App.vue'

const mocks = vi.hoisted(() => ({
  api: { listSessions: vi.fn(), listProjects: vi.fn(), adminAccess: vi.fn(), getOnboarding: vi.fn(), saveOnboarding: vi.fn(), needsYou: vi.fn() },
  auth: { enabled: true, isAuthenticated: true, user: 'alice', login: vi.fn(), logout: vi.fn() },
  config: { gitEnabled: false, version: 'dev', repoUrl: '' }
}))
vi.mock('./api.js', () => ({ api: mocks.api, auth: mocks.auth, config: mocks.config }))
const stubs = { ProjectSidebar: { props: ['sessions', 'projects'], template: '<div data-side>{{ sessions.length }} sessions, {{ projects.length }} projects</div>' },
  SettingsView: true, AdminView: true, NewSessionDialog: true, EditSessionDialog: true, DuplicateSessionDialog: true, ShareSessionDialog: true,
  SharedSessionView: true, TerminalView: true, SessionsView: { template: '<div data-list-stub />' }, HomeView: { template: '<div data-home-stub />' }, OnboardingGuide: true }

const down = Object.assign(new Error('The request failed (HTTP 500).'), { status: 500 })
const session = { id: 's1', title: 'Shop', phase: 'Running', mode: 'Interactive', projectId: 'p1' }
let wrapper
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  localStorage.clear()
  mocks.auth.login.mockReset()
  for (const call of Object.values(mocks.api)) call.mockReset()
  mocks.api.listSessions.mockResolvedValue([session])
  mocks.api.listProjects.mockResolvedValue([{ id: 'p1', name: 'Web shop' }])
  mocks.api.adminAccess.mockResolvedValue({ isAdmin: false })
  mocks.api.getOnboarding.mockResolvedValue({ version: 1, done: [], demoSessionIds: [] })
  mocks.api.needsYou.mockResolvedValue({ decisions: [], approvals: [] })
})
afterEach(() => { wrapper.unmount(); vi.useRealTimers() })
async function open(path = '/') {
  history.replaceState({}, '', path)
  wrapper = mount(App, { global: { stubs }, attachTo: document.body })
  await flushPromises()
}
const wait = async ms => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }
const notice = () => wrapper.find('[data-load-problem]').exists() ? wrapper.get('[data-load-problem] span').text() : null

it('shows the sessions when only the projects fail, and says so', async () => {
  mocks.api.listProjects.mockRejectedValue(down)
  await open()
  expect(wrapper.get('[data-side]').text()).toBe('1 sessions, 0 projects')
  expect(wrapper.find('[data-home-stub]').exists()).toBe(true)
  expect(notice()).toMatch(/^Your projects could not be loaded/)
  // The sessions keep their pace; the projects are asked for less and less often.
  await wait(60_000)
  expect(mocks.api.listSessions).toHaveBeenCalledTimes(13)
  expect(mocks.api.listProjects.mock.calls.length).toBeLessThan(6)
  mocks.api.listProjects.mockResolvedValue([{ id: 'p1', name: 'Web shop' }])
  await wait(65_000)
  expect(wrapper.get('[data-side]').text()).toBe('1 sessions, 1 projects')
  expect(notice()).toBe(null)
})

it('never shows the empty account while the sessions are unknown, and keeps one notice until they are there', async () => {
  mocks.api.listSessions.mockRejectedValue(down)
  await open()
  const element = wrapper.get('[data-load-problem]').element
  for (const [pause, calls] of [[5000, 2], [10_000, 3], [20_000, 4], [40_000, 5], [60_000, 6], [60_000, 7]]) {
    await wait(pause - 1)
    expect(mocks.api.listSessions).toHaveBeenCalledTimes(calls - 1)
    await wait(1)
    expect(mocks.api.listSessions).toHaveBeenCalledTimes(calls)
    expect(wrapper.find('[data-home-stub]').exists()).toBe(false)
    expect(wrapper.get('[data-load-problem]').element).toBe(element)
    expect(notice()).toBe('Your sessions could not be loaded. Trying again…')
  }
  mocks.api.listSessions.mockResolvedValue([session])
  await wrapper.get('[data-load-again]').trigger('click')
  await flushPromises()
  expect(notice()).toBe(null)
  expect(wrapper.find('[data-home-stub]').exists()).toBe(true)
  await wait(5000)
  expect(mocks.api.listSessions).toHaveBeenCalledTimes(9)
})

it('does the same on the session list, and keeps a list that is already there', async () => {
  mocks.api.listSessions.mockRejectedValue(down)
  await open('/sessions')
  expect(wrapper.find('[data-list-stub]').exists()).toBe(false)
  mocks.api.listSessions.mockResolvedValue([session])
  await wait(5000)
  expect(wrapper.find('[data-list-stub]').exists()).toBe(true)
  mocks.api.listSessions.mockRejectedValue(down)
  await wait(5000)
  expect(notice()).toBe(null)
  await wait(5000)
  expect(notice()).toMatch(/may be out of date/)
  expect(wrapper.get('[data-side]').text()).toContain('1 sessions')
})

it('stops asking when the sign-in has ended, and offers to sign in', async () => {
  mocks.api.listSessions.mockRejectedValue(Object.assign(new Error('Your sign-in has expired. Sign in again.'), { status: 401 }))
  await open()
  expect(notice()).toMatch(/^Your sign-in has expired/)
  await wait(300_000)
  expect(mocks.api.listSessions).toHaveBeenCalledTimes(1)
  await wrapper.get('[data-load-again]').trigger('click')
  expect(mocks.auth.login).toHaveBeenCalledTimes(1)
})
