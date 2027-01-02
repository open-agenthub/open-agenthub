// @vitest-environment happy-dom
// A half-written New task survives a look at another page (#857), through the real page.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import App from './App.vue'

const mocks = vi.hoisted(() => ({ api: {}, auth: { enabled: true, isAuthenticated: true, user: 'alice', login: vi.fn(), signInAgain: vi.fn(), logout: vi.fn() } }))
vi.mock('./api.js', () => ({ api: mocks.api, auth: mocks.auth, config: { gitEnabled: false, version: 'dev', repoUrl: '' } }))
vi.mock('./auth.js', async original => ({ ...await original(), auth: mocks.auth, config: { gitEnabled: false, version: 'dev', repoUrl: '' } }))
const session = { id: 's1', title: 'Existing', phase: 'Running', mode: 'Interactive', repos: [] }
const stubs = { SettingsView: true, AdminView: true, UsageView: true, SessionsView: { emits: ['new'], template: '<button data-stub-routine @click="$emit(\'new\')" />' },
  ProjectSidebar: { emits: ['new', 'select'], template: '<div><button data-stub-project @click="$emit(\'new\', \'p1\')" /><button data-stub-session @click="$emit(\'select\', \'s1\')" /></div>' },
  EditSessionDialog: true, DuplicateSessionDialog: true, ShareSessionDialog: true, SharedSessionView: true, HomeView: true, RepoPicker: true,
  TerminalView: { template: '<div data-terminal-stub />' },
  OnboardingGuide: { emits: ['new'], template: `<button data-stub-guide @click="$emit('new', { prompt: 'From the guide', path: 'browser', step: 'schedule' })" />` } }
let wrapper
beforeEach(async () => {
  localStorage.clear()
  history.replaceState({}, '', '/')
  vi.spyOn(globalThis, 'setInterval').mockReturnValue(1)
  const answers = { listSessions: [session], listProjects: [{ id: 'p1', name: 'Website', secretIds: ['a'] }], adminAccess: { isAdmin: false }, getOnboarding: { version: 1, done: [], demoSessionIds: [] },
    saveOnboarding: null, needsYou: { decisions: [], approvals: [] }, sessionDefaults: { autoApprove: true }, getCredentialStatus: {}, listProviderAccounts: {}, getAllowedAgents: { agents: ['Claude'] },
    mcpServers: [], listSecrets: [{ id: 'a', name: 'A', delivery: 'env' }, { id: 'b', name: 'B', delivery: 'env' }] }
  for (const [name, value] of Object.entries(answers)) mocks.api[name] = vi.fn().mockResolvedValue(value)
  mocks.api.createSession = vi.fn().mockResolvedValue({ id: 's1' })
  wrapper = mount(App, { global: { stubs }, attachTo: document.body })
  await flushPromises()
})
afterEach(() => { wrapper.unmount(); vi.restoreAllMocks() })
const go = async selector => { await wrapper.get(selector).trigger('click'); await flushPromises() }
const text = () => wrapper.get('[data-new-task]:is(textarea)')
const newTask = 'button[data-new-task]'

it('keeps text, choices and options until the task is started', async () => {
  await go(newTask)
  await text().setValue('Sort the inbox')
  await wrapper.get('[data-new-auto-approve]').setValue(false)
  await go('[data-stub-session]')
  expect(wrapper.find('[data-terminal-stub]').exists()).toBe(true)
  expect(wrapper.find('textarea[data-new-task]').exists()).toBe(false)
  await go(newTask)
  expect(text().element.value).toBe('Sort the inbox')
  expect(wrapper.get('[data-new-auto-approve]').element.checked).toBe(false)
  await go('[data-submit]')
  await go(newTask)
  expect(text().element.value).toBe('')
})

it('Cancel drops it, and an untouched page starts new', async () => {
  await go(newTask)
  await text().setValue('Not this')
  await go('[data-new-cancel]')
  await go('[data-stub-project]')
  expect(text().element.value).toBe('')
  expect(wrapper.get('select[aria-label="Project"]').element.value).toBe('p1')
  await go('[data-stub-session]')
  await go(newTask)
  expect(wrapper.get('select[aria-label="Project"]').element.value).toBe('')
})

it('a project’s + and New routine change only that in the kept task', async () => {
  await go(newTask)
  await text().setValue('Check the site')
  await go('[data-stub-session]')
  await go('[data-stub-project]')
  expect(text().element.value).toBe('Check the site')
  expect(wrapper.get('select[aria-label="Project"]').element.value).toBe('p1')
  await go('[data-nav="routines"]')
  await go('[data-stub-routine]')
  expect(text().element.value).toBe('Check the site')
  expect(wrapper.get('[data-when="routine"]').attributes('aria-pressed')).toBe('true')
})

it('a task from the guide neither takes the person’s own place nor stays', async () => {
  await go(newTask)
  await text().setValue('Mine')
  await go('[data-nav="guide"]')
  await go('[data-stub-guide]')
  expect(text().element.value).toBe('From the guide')
  await go('[data-stub-session]')
  await go(newTask)
  expect(text().element.value).toBe('Mine')
})

it('two cancelled tasks from the guide leave the person’s own', async () => {
  await go(newTask)
  await text().setValue('Mine')
  for (let i = 0; i < 2; i++) {
    await go('[data-nav="guide"]')
    await go('[data-stub-guide]')
    expect(text().element.value).toBe('From the guide')
    await go('[data-new-cancel]')
  }
  await go(newTask)
  expect(text().element.value).toBe('Mine')
})

it('drops a secret and a typed value that are gone or unsaved when the person comes back', async () => {
  await go('[data-stub-project]')
  await text().setValue('Deploy')
  mocks.api.listSecrets.mockResolvedValue([{ id: 'b', name: 'B', delivery: 'env' }])
  await go('[data-stub-session]')
  await go(newTask)
  await go('[data-submit]')
  const sent = mocks.api.createSession.mock.calls[0][0]
  expect(sent.projectId).toBe('p1')
  expect(sent.secretIds || []).not.toContain('a')
})

it('a start that finishes elsewhere leaves the person where they are', async () => {
  let finish
  mocks.api.createSession.mockReturnValue(new Promise(resolve => { finish = resolve }))
  await go(newTask)
  await text().setValue('Slow start')
  await go('[data-submit]')
  await go('[data-nav="usage"]')
  finish({ id: 's1' })
  await flushPromises()
  expect(wrapper.find('[data-terminal-stub]').exists()).toBe(false)
  await go(newTask)
  expect(text().element.value).toBe('')
})

it('keeps a file across navigation until Cancel and leaves dropped text to the editor', async () => {
  await go(newTask)
  for (const type of ['dragover', 'drop']) {
    const event = new Event(type, { bubbles: true, cancelable: true })
    event.dataTransfer = { types: ['text/plain'] }
    expect(text().element.dispatchEvent(event)).toBe(true)
  }
  await text().trigger('drop', { dataTransfer: { types: ['Files'], files: [new File(['x'], 'draft.txt')] } })
  await go('[data-stub-session]')
  await go(newTask)
  expect(wrapper.get('[data-attachment]').text()).toContain('draft.txt')
  const leave = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
  expect(leave()).toBe(false)
  await go('[data-new-cancel]')
  expect(leave()).toBe(true)
  await go(newTask)
  expect(wrapper.find('[data-attachment]').exists()).toBe(false)
  expect(leave()).toBe(true)
  expect(mocks.api.createSession).not.toHaveBeenCalled()
})
