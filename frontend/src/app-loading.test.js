// @vitest-environment happy-dom
// What the app shows while the hub does not answer, and how often it asks again (#906).
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import App from './App.vue'

const mocks = vi.hoisted(() => ({
  api: { listSessions: vi.fn(), listProjects: vi.fn(), adminAccess: vi.fn(), getOnboarding: vi.fn(), saveOnboarding: vi.fn(), needsYou: vi.fn() },
  auth: { enabled: true, isAuthenticated: true, user: 'alice', login: vi.fn(), signInAgain: vi.fn(), logout: vi.fn() },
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

const answerLater = () => { let answer, fail; const promise = new Promise((resolve, reject) => { answer = resolve; fail = reject }); return { promise, answer, fail } }

it.each(['answers an empty list', 'fails'])('leaves out a poll that %s after a later request was answered', async how => {
  const old = answerLater(), oldProjects = answerLater()
  mocks.api.listSessions.mockRejectedValueOnce(down).mockReturnValueOnce(old.promise)
  mocks.api.listProjects.mockRejectedValueOnce(down).mockReturnValueOnce(oldProjects.promise)
  await open()
  await wait(5000)
  expect(mocks.api.listProjects).toHaveBeenCalledTimes(2)
  await wrapper.get('[data-load-again]').trigger('click')
  await flushPromises()
  expect(wrapper.get('[data-side]').text()).toBe('1 sessions, 1 projects')
  for (const request of [old, oldProjects]) how === 'fails' ? request.fail(Object.assign(new Error('x'), { status: 401 })) : request.answer([])
  await flushPromises()
  expect(wrapper.get('[data-side]').text()).toBe('1 sessions, 1 projects')
  expect(notice()).toBe(null)
  await wait(5000)
  expect(mocks.api.listSessions).toHaveBeenCalledTimes(4)
})

it('asks again at once when the tab comes back while an attempt hangs, and leaves out its older answers', async () => {
  const old = answerLater()
  mocks.api.listSessions.mockReturnValueOnce(new Promise(() => {}))
  mocks.api.needsYou.mockReturnValueOnce(old.promise)
  await open()
  expect(wrapper.find('[data-side]').text()).toContain('0 sessions')
  window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online'))
  await wait(1000)
  expect(mocks.api.listSessions).toHaveBeenCalledTimes(2)
  expect(wrapper.get('[data-side]').text()).toContain('1 sessions')
  // An approval answered meanwhile must not come back into the Inbox.
  old.answer({ decisions: [], approvals: [{ id: 'p1', sessionId: 's1', canAnswer: true }] })
  await flushPromises()
  expect(wrapper.find('[data-nav-needs-you]').exists()).toBe(false)
  mocks.api.needsYou.mockResolvedValue({ decisions: [], approvals: [{ id: 'p2', sessionId: 's1', canAnswer: true }] })
  await wait(5000)
  expect(wrapper.find('[data-nav-needs-you]').exists()).toBe(true)
})

it('keeps asking for sessions while the projects never answer, and says so', async () => {
  mocks.api.listProjects.mockReturnValue(new Promise(() => {}))
  await open()
  expect(wrapper.get('[data-side]').text()).toBe('1 sessions, 0 projects')
  await wait(19_000)
  expect(mocks.api.listProjects).toHaveBeenCalledTimes(1)
  await wait(1000)
  expect(notice()).toMatch(/^Your projects could not be loaded/)
  await wait(100_000)
  expect(mocks.api.listSessions).toHaveBeenCalledTimes(25)
  expect(mocks.api.listProjects.mock.calls.length).toBeGreaterThan(2)
})

it.each(['listSessions', 'needsYou', 'getOnboarding'])('goes on when %s never answers', async call => {
  mocks.api[call].mockReturnValue(new Promise(() => {}))
  await open()
  await wait(20_000)
  if (call === 'listSessions') expect(notice()).toMatch(/^Your sessions could not be loaded/)
  else expect(wrapper.get('[data-side]').text()).toContain('1 sessions')
  await wait(100_000)
  expect(mocks.api.listSessions.mock.calls.length).toBeGreaterThan(3)
})

it('asks again at once with Try now while an attempt hangs', async () => {
  mocks.api.listSessions.mockRejectedValueOnce(down).mockReturnValueOnce(new Promise(() => {})).mockReturnValueOnce(new Promise(() => {}))
  await open()
  await wait(5000)
  await wrapper.get('[data-load-again]').trigger('click')
  await wrapper.get('[data-load-again]').trigger('click')
  await flushPromises()
  expect(mocks.api.listSessions).toHaveBeenCalledTimes(4)
  expect(wrapper.get('[data-side]').text()).toContain('1 sessions')
  await wait(25_000)
  expect(notice()).toBe(null)
})
