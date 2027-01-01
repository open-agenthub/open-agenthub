// @vitest-environment happy-dom
// When the getting-started guide (#692) opens by itself, and how it is reached again.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import App from './App.vue'

const mocks = vi.hoisted(() => ({
  api: { listSessions: vi.fn(), listProjects: vi.fn(), adminAccess: vi.fn(), getOnboarding: vi.fn(), saveOnboarding: vi.fn(), needsYou: vi.fn() },
  auth: { enabled: true, isAuthenticated: true, user: 'alice', login: vi.fn(), signInAgain: vi.fn(), logout: vi.fn() },
  config: { gitEnabled: false, version: 'dev', repoUrl: '' }
}))
vi.mock('./api.js', () => ({ api: mocks.api, auth: mocks.auth, config: mocks.config }))
const stubs = { ProjectSidebar: true, SettingsView: true, AdminView: true,
  NewSessionDialog: { props: ['initialPrompt', 'initialMode', 'initialSchedule', 'initialTitle'], emits: ['close', 'created'],
    template: `<div data-new-stub :data-mode="initialMode" :data-schedule="initialSchedule" :data-title="initialTitle">{{ initialPrompt }}<button data-stub-cancel @click="$emit('close')" /><button data-stub-create @click="$emit('created', { id: 'n1' })" /></div>` },
  EditSessionDialog: true, DuplicateSessionDialog: true, ShareSessionDialog: true, SharedSessionView: true,
  TerminalView: { props: ['session'], template: '<div data-terminal-stub>{{ session.id }}</div>' },
  HomeView: { template: '<div data-home-stub />' },
  OnboardingGuide: { props: ['state', 'resume'], emits: ['new', 'close', 'open-session', 'home'],
    template: `<div data-guide-stub :data-resume-step="resume?.step"><button data-stub-new @click="$emit('new', { prompt: 'Do this', mode: 'Scheduled', path: 'browser', step: 'schedule' })" />
      <button data-stub-template @click="$emit('new', { prompt: 'Template', mode: 'Scheduled', schedule: '0 7 * * 1-5', title: 'Briefing', path: null, step: 'goal', done: 'template:office' })" />
      <button data-stub-demo @click="$emit('open-session', { id: 'd1', kind: 'assistant', path: 'assistant', step: 'assistant-demo' })" />
      <button data-stub-routines @click="$emit('home', 'routines')" /></div>` } }

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(globalThis, 'setInterval').mockReturnValue(1)
  mocks.api.listSessions.mockResolvedValue([])
  mocks.api.listProjects.mockResolvedValue([])
  mocks.api.adminAccess.mockResolvedValue({ isAdmin: false })
  mocks.api.getOnboarding.mockResolvedValue(null)
  mocks.api.saveOnboarding.mockResolvedValue(null)
  mocks.api.needsYou.mockResolvedValue({ decisions: [], approvals: [] })
})
afterEach(() => { vi.restoreAllMocks() })

async function app(path = '/') {
  history.replaceState({}, '', path)
  const wrapper = mount(App, { global: { stubs }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

describe('getting-started guide in the app', () => {
  it('opens by itself on Home for a new user and moves the address to /getting-started', async () => {
    const wrapper = await app()
    expect(wrapper.find('[data-guide-stub]').exists()).toBe(true)
    expect(location.pathname).toBe('/getting-started')
    wrapper.unmount()
  })

  it('is stored as shown when it opens by itself, so Home stays Home afterwards', async () => {
    mocks.api.saveOnboarding.mockImplementation(async state => { mocks.api.getOnboarding.mockResolvedValue(state) })
    let wrapper = await app()
    expect(mocks.api.saveOnboarding).toHaveBeenCalledTimes(1)
    wrapper.unmount()
    wrapper = await app()
    expect(wrapper.find('[data-guide-stub]').exists()).toBe(false)
    expect(wrapper.find('[data-home-stub]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('stays closed for a user who owns sessions, or who saw it before', async () => {
    mocks.api.listSessions.mockResolvedValue([{ id: 's1', title: 'Existing', phase: 'Running' }])
    let wrapper = await app()
    expect(wrapper.find('[data-guide-stub]').exists()).toBe(false)
    wrapper.unmount()
    mocks.api.listSessions.mockResolvedValue([])
    mocks.api.getOnboarding.mockResolvedValue({ version: 1, done: [], demoSessionIds: [], dismissedAt: '2026-12-21T00:00:00Z' })
    wrapper = await app()
    expect(wrapper.find('[data-guide-stub]').exists()).toBe(false)
    await wrapper.get('[data-nav="guide"]').trigger('click')
    expect(wrapper.find('[data-guide-stub]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('stays closed when the sessions could not be loaded', async () => {
    mocks.api.listSessions.mockRejectedValue(new Error('down'))
    const wrapper = await app()
    expect(wrapper.find('[data-guide-stub]').exists()).toBe(false)
    expect(mocks.api.saveOnboarding).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('does not take over a direct link to a settings page', async () => {
    const wrapper = await app('/settings/credentials')
    expect(wrapper.find('[data-guide-stub]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('hands the task and mode to New session, and Cancel returns to the guide at the same step', async () => {
    const wrapper = await app('/getting-started')
    await wrapper.get('[data-stub-new]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-new-stub]').text()).toBe('Do this')
    expect(wrapper.get('[data-new-stub]').attributes('data-mode')).toBe('Scheduled')
    expect(wrapper.get('[data-guide-return]').text()).toContain('Cancel takes you back')
    await wrapper.get('[data-stub-cancel]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-guide-stub]').attributes('data-resume-step')).toBe('schedule')
    wrapper.unmount()
  })

  it('hands a ready-made task with its weekday schedule to New session and records it as started (#700)', async () => {
    mocks.api.createSession = vi.fn()
    const wrapper = await app('/getting-started')
    await wrapper.get('[data-stub-template]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-new-stub]').attributes('data-schedule')).toBe('0 7 * * 1-5')
    expect(wrapper.get('[data-new-stub]').attributes('data-title')).toBe('Briefing')
    await wrapper.get('[data-stub-create]').trigger('click')
    await flushPromises()
    expect(mocks.api.saveOnboarding.mock.calls.at(-1)[0].done).toContain('template:office')
    expect(mocks.api.saveOnboarding.mock.calls.flatMap(c => c[0].done)).not.toContain('null:started')
    wrapper.unmount()
  })

  it('leads to Routines and back to the guide', async () => {
    const wrapper = await app('/getting-started')
    await wrapper.get('[data-stub-routines]').trigger('click')
    await flushPromises()
    expect(location.pathname).toBe('/routines')
    await wrapper.get('[data-guide-return-open]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-guide-stub]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('drops the guide task when New session is left: the next "New task" is empty, Interactive and unattributed (#700)', async () => {
    const wrapper = await app('/getting-started')
    await wrapper.get('[data-stub-template]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-stub-cancel]').trigger('click')
    await flushPromises()
    // Back in the guide at the same place.
    expect(wrapper.find('[data-guide-stub]').exists()).toBe(true)
    await wrapper.get('[data-new-task]').trigger('click')
    await flushPromises()
    const form = wrapper.get('[data-new-stub]')
    expect(form.text()).toBe('')
    expect(form.attributes('data-mode') || '').toBe('')
    expect(form.attributes('data-schedule') || '').toBe('')
    expect(form.attributes('data-title') || '').toBe('')
    expect(wrapper.find('[data-guide-return]').exists()).toBe(false)
    await wrapper.get('[data-stub-create]').trigger('click')
    await flushPromises()
    expect(mocks.api.saveOnboarding.mock.calls.flatMap(c => c[0].done)).not.toContain('template:office')

    // Leaving by another route (the sidebar's Getting started) drops it as well.
    await wrapper.get('[data-nav="guide"]').trigger('click'); await flushPromises()
    await wrapper.get('[data-stub-template]').trigger('click'); await flushPromises()
    await wrapper.get('[data-nav="guide"]').trigger('click'); await flushPromises()
    await wrapper.get('[data-new-task]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-new-stub]').text()).toBe('')
    wrapper.unmount()
  })

  it('shows the demo bar only on that demo, drops it elsewhere, and closes the loop once the question is answered', async () => {
    const demo = { id: 'd1', title: 'Demo · Assistant', phase: 'Running', mode: 'Interactive' }
    const other = { id: 'o1', title: 'Other', phase: 'Running', mode: 'Interactive', accessRole: 'Viewer' }
    mocks.api.listSessions.mockResolvedValue([demo, other])
    const later = vi.spyOn(globalThis, 'setTimeout')
    const wrapper = await app('/getting-started')
    // The list's own timer, run now instead of in five seconds.
    const poll = async () => { await later.mock.calls.filter(([, ms]) => ms === 5000).at(-1)[0](); await flushPromises() }
    await wrapper.get('[data-stub-demo]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-terminal-stub]').text()).toBe('d1')
    expect(wrapper.find('[data-guide-return]').exists()).toBe(true)
    // The question arrives in Needs you, then is answered.
    mocks.api.needsYou.mockResolvedValue({ decisions: [{ id: 'q', sessionId: 'd1', question: 'Which?' }], approvals: [] })
    await poll()
    expect(wrapper.get('[data-guide-return]').text()).toContain('Answer it in your Inbox')
    mocks.api.needsYou.mockResolvedValue({ decisions: [], approvals: [] })
    await poll()
    expect(wrapper.get('[data-guide-return]').text()).toContain('your agent asked, you decided')
    expect(mocks.api.saveOnboarding.mock.calls.at(-1)[0].done).toContain('assistant:answered')
    await wrapper.get('[data-guide-return-continue]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-guide-stub]').attributes('data-resume-step')).toBe('reach')
    // A fresh demo, then an unrelated session: the bar does not follow.
    await wrapper.get('[data-stub-demo]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-guide-return]').exists()).toBe(true)
    await wrapper.get('[data-nav="guide"]').trigger('click')
    await flushPromises()
    history.pushState({}, '', '/s/o1'); window.dispatchEvent(new PopStateEvent('popstate')); await flushPromises()
    expect(wrapper.get('[data-terminal-stub]').text()).toBe('o1')
    expect(wrapper.find('[data-guide-return]').exists()).toBe(false)
    wrapper.unmount()
  })
})
