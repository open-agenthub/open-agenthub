// @vitest-environment happy-dom
// When a refused request sends the person to the sign-in page (#927). With the real api.js, which used
// to start the sign-in before the page could see that the answer was late.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import App from './App.vue'
import { api } from './api.js'

const mocks = vi.hoisted(() => {
  const signInAgain = vi.fn()
  return { signInAgain, auth: { enabled: true, isAuthenticated: true, user: 'alice', login: vi.fn(), signInAgain, logout: vi.fn() } }
})
vi.mock('./auth.js', async original => ({ ...await original(), auth: mocks.auth, signInAgain: mocks.signInAgain, login: mocks.auth.login,
  getToken: async () => 'token', getIdToken: () => null, config: { gitEnabled: false, version: 'dev', repoUrl: '' } }))
const stubs = { ProjectSidebar: { props: ['sessions', 'projects'], template: '<div data-side>{{ sessions.length }} sessions, {{ projects.length }} projects</div>' },
  SettingsView: true, AdminView: true, NewSessionDialog: true, EditSessionDialog: true, DuplicateSessionDialog: true, ShareSessionDialog: true,
  SharedSessionView: true, TerminalView: true, SessionsView: true, HomeView: { template: '<div data-home-stub />' }, OnboardingGuide: true }

const answers = {
  '/api/sessions': [{ id: 's1', title: 'Shop', phase: 'Running', mode: 'Interactive', projectId: 'p1' }], '/api/sessions/shared': [],
  '/api/projects': [{ id: 'p1', name: 'Web shop' }], '/api/session-organization/order': [], '/api/needs-you': { decisions: [], approvals: [] }
}
const polled = Object.keys(answers)
const reply = (status, body) => ({ status, ok: status < 400, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) })
const ok = url => reply(200, answers[url] ?? {})
let wrapper, fetched, respond
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  localStorage.clear()
  mocks.auth.login.mockReset(); mocks.signInAgain.mockReset()
  fetched = []; respond = ok
  vi.stubGlobal('fetch', async url => { fetched.push(url); return respond(url) })
  history.replaceState({}, '', '/')
})
afterEach(() => { wrapper.unmount(); vi.useRealTimers(); vi.unstubAllGlobals() })
async function open() {
  wrapper = mount(App, { global: { stubs }, attachTo: document.body })
  await flushPromises()
}
const wait = async ms => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }
const notice = () => wrapper.find('[data-load-problem]').exists() ? wrapper.get('[data-load-problem] span').text() : null
const count = url => fetched.filter(asked => asked === url).length
// Coming back to the tab asks for everything again, also while an older request hangs.
async function comeBack() { window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online')); await flushPromises(); await wait(250) }

it.each(polled)('a late refusal of %s leaves a signed-in person where they are', async late => {
  let refuse
  const old = new Promise(resolve => { refuse = () => resolve(reply(401)) })
  respond = url => url === late && count(late) === 1 ? old : ok(url)
  await open()
  await comeBack()
  // Whatever list it was, another request was answered after it was asked.
  expect(wrapper.get('[data-side]').text()).toBe('1 sessions, 1 projects')
  refuse()
  await flushPromises()
  expect(mocks.signInAgain).not.toHaveBeenCalled()
  expect(mocks.auth.login).not.toHaveBeenCalled()
  expect(wrapper.get('[data-side]').text()).toBe('1 sessions, 1 projects')
  expect(notice()).toBe(null)
  const before = count('/api/sessions')
  await wait(5000)
  expect(count('/api/sessions')).toBe(before + 1)
})

it('an expired sign-in starts one sign-in, however many requests are refused, and asks no more', async () => {
  await open()
  respond = () => reply(401)
  await wait(5000)
  expect(mocks.signInAgain).toHaveBeenCalledTimes(1)
  expect(notice()).toMatch(/sign-in has expired/)
  const before = fetched.length
  await wait(120_000)
  expect(fetched.length).toBe(before)
  expect(mocks.signInAgain).toHaveBeenCalledTimes(1)
})

it.each(polled.filter(url => url !== '/api/sessions/shared'))('a refusal of %s alone is enough when nothing else is answered', async url => {
  respond = asked => asked === url ? reply(401) : new Promise(() => {})
  await open()
  expect(mocks.signInAgain).toHaveBeenCalledTimes(1)
})

it('every other request still starts the sign-in itself', async () => {
  await open()
  respond = () => reply(401)
  for (const ask of [() => api.listSessions(), () => api.listProjects(), () => api.listSkills?.() ?? api.gitProviders()]) {
    mocks.signInAgain.mockClear()
    expect(await ask().catch(error => error)).toMatchObject({ status: 401 })
    expect(mocks.signInAgain).toHaveBeenCalled()
  }
})
