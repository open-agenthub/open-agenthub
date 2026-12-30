import { browserZone } from '../lib/schedule.js'
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import NewSessionDialog from './NewSessionDialog.vue'
import EditSessionDialog from './EditSessionDialog.vue'
import DuplicateSessionDialog from './DuplicateSessionDialog.vue'
import { SessionWorkspaceStub } from './workspace/session-workspace-stub.js'
import TerminalView from './TerminalView.vue'
import SessionList from './SessionList.vue'
import SessionsView from './SessionsView.vue'

const mocks = vi.hoisted(() => ({
  api: {
    createSession: vi.fn(), updateSession: vi.fn(), duplicateSession: vi.fn(),
    getCredentialStatus: vi.fn(), getAllowedAgents: vi.fn(), mcpServers: vi.fn(),
    listProviderAccounts: vi.fn(),
    getTranscript: vi.fn().mockResolvedValue(''),
    getConversation: vi.fn().mockResolvedValue({ source: 'scrollback', entries: [], text: '', nextOffset: 0, length: 0 }),
    listPermissions: vi.fn().mockResolvedValue([]),
    listSessionMessages: vi.fn().mockResolvedValue([])
  },
  config: { gitEnabled: false }
}))
vi.mock('../api.js', () => ({
  api: mocks.api, config: mocks.config,
  getSharedTranscript: vi.fn().mockResolvedValue(''),
  getSharedConversation: vi.fn().mockResolvedValue({ source: 'scrollback', entries: [], text: '', nextOffset: 0, length: 0 })
}))

const mountOptions = { global: { stubs: { RepoPicker: { template: '<div data-repo-picker></div>' } } } }
const NOW = Date.parse('2026-10-10T12:00:00Z')
const inMs = ms => new Date(NOW + ms).toISOString()
const baseSession = {
  id: 's1', title: 'Existing', mode: 'Interactive', agent: 'Claude', authMode: 'Subscription',
  policy: { allowedTools: [], allowedMcpTools: [], allowedCommands: [] }, repos: [], cpu: '500m', memory: '1Gi'
}

describe('auto-delete in the session dialogs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    // Every login and key stored: an unattended session without one is refused before the request
    // (#700), and these tests are about what the request carries.
    mocks.api.getCredentialStatus.mockResolvedValue({ anthropicApiKey: true, openAiApiKey: true, cursorApiKey: true, openCodeApiKey: true,
      claudeSubscription: true, codexSubscription: true, cursorSubscription: true, openclawSubscription: true, opencodeSubscription: true })
    mocks.api.getAllowedAgents.mockResolvedValue({ agents: ['Claude', 'Codex', 'Cursor', 'OpenClaw'] })
    mocks.api.mcpServers.mockResolvedValue([])
    mocks.api.listProviderAccounts.mockResolvedValue({})
    mocks.api.createSession.mockResolvedValue({ id: 'new' })
    mocks.api.updateSession.mockResolvedValue({ id: 's1' })
    mocks.api.duplicateSession.mockResolvedValue({ id: 'copy' })
  })
  afterEach(() => vi.useRealTimers())

  it('creates without a deadline by default, and with seconds and a basis when switched on', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    expect(wrapper.find('[data-auto-delete-amount]').exists()).toBe(false)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0]).toMatchObject({ autoDeleteAfterSeconds: null, autoDeleteFrom: null })

    mocks.api.createSession.mockClear()
    await wrapper.get('[data-auto-delete-toggle]').trigger('click')
    await wrapper.get('[data-auto-delete-amount]').setValue('3')
    await wrapper.get('[data-auto-delete-unit="days"]').trigger('click')
    await wrapper.get('[data-auto-delete-from="start"]').trigger('click')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0]).toMatchObject({ autoDeleteAfterSeconds: 259200, autoDeleteFrom: 'start' })
  })

  it('locks a scheduled session to the start basis', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    await wrapper.get('[data-auto-delete-toggle]').trigger('click')
    expect(wrapper.get('[data-auto-delete-from="lastActivity"]').classes()).toContain('on')

    await wrapper.get('[data-when="routine"]').trigger('click')
    expect(wrapper.get('[data-auto-delete-from="lastActivity"]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-auto-delete-from="start"]').classes()).toContain('on')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0]).toMatchObject({ autoDeleteFrom: 'start' })
  })

  it('takes a scheduled task with its schedule from the getting-started guide (#700)', async () => {
    const hint = 'Runs on weekdays at 8:00 your time.'
    const wrapper = mount(NewSessionDialog, { props: { projects: [], initialPrompt: 'Check prices', initialMode: 'Scheduled', initialSchedule: '0 8 * * 1-5', initialScheduleHint: hint, initialTitle: 'Keep an eye on a price' }, ...mountOptions })
    await flushPromises()
    expect(wrapper.get('[data-new-schedule-local]').text()).toBe(hint)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0]).toMatchObject({ mode: 'Scheduled', schedule: '0 8 * * 1-5', timeZone: browserZone(), prompt: 'Check prices', title: 'Keep an eye on a price' })
  })

  it('starts on the first [placeholder], refuses a schedule with any left and asks once for an interactive task (#700)', async () => {
    const prompt = 'Check the price of [product] at [2–3 shops].'
    const scheduled = mount(NewSessionDialog, { attachTo: document.body, props: { projects: [], initialPrompt: prompt, initialMode: 'Scheduled', initialSchedule: '0 8 * * 1-5' }, ...mountOptions })
    await flushPromises()
    const box = scheduled.get('[data-new-task]').element
    expect(document.activeElement).toBe(box)
    expect(box.value.slice(box.selectionStart, box.selectionEnd)).toBe('[product]')
    expect(scheduled.get('[data-new-placeholders]').text()).toContain('[product], [2–3 shops]')
    await scheduled.get('[data-submit]').trigger('click')
    await scheduled.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession).not.toHaveBeenCalled()
    expect(scheduled.get('[role="alert"]').text()).toContain('replace them first')
    await scheduled.get('[data-new-task]').setValue('Check the price of a kettle at two shops.')
    await scheduled.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession).toHaveBeenCalledOnce()
    scheduled.unmount()

    mocks.api.createSession.mockClear()
    const interactive = mount(NewSessionDialog, { props: { projects: [], initialPrompt: prompt }, ...mountOptions })
    await flushPromises()
    await interactive.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession).not.toHaveBeenCalled()
    await interactive.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession).toHaveBeenCalledOnce()
    // A form opened without a guide task never checks for brackets.
    mocks.api.createSession.mockClear()
    const plain = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    await plain.get('[data-new-task]').setValue('Use [x] as the name')
    await plain.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession).toHaveBeenCalledOnce()
  })

  it('prefills the edit dialog, shows the remaining time, and sends 0 to switch off', async () => {
    const session = { ...baseSession, autoDeleteAfterSeconds: 172800, autoDeleteFrom: 'start', expiresAt: inMs(2 * 86400e3 + 3 * 3600e3) }
    const wrapper = mount(EditSessionDialog, { props: { session, projects: [] }, ...mountOptions })
    await flushPromises()
    expect(wrapper.get('[data-auto-delete-toggle]').attributes('aria-checked')).toBe('true')
    expect(wrapper.get('[data-auto-delete-amount]').element.value).toBe('2')
    expect(wrapper.get('[data-auto-delete-unit="days"]').classes()).toContain('on')
    expect(wrapper.get('[data-auto-delete-from="start"]').classes()).toContain('on')
    expect(wrapper.get('[data-auto-delete-expires]').text()).toBe('Deletes in 2 d 3 h (2 days after the start)')

    await wrapper.get('[data-auto-delete-amount]').setValue('12')
    await wrapper.get('[data-auto-delete-unit="hours"]').trigger('click')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ autoDeleteAfterSeconds: 43200, autoDeleteFrom: 'start' }))

    mocks.api.updateSession.mockClear()
    await wrapper.get('[data-auto-delete-toggle]').trigger('click')
    await wrapper.get('[data-submit]').trigger('click')
    // null would mean "unchanged"; 0 is how the API is told to switch the deadline off.
    expect(mocks.api.updateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ autoDeleteAfterSeconds: 0, autoDeleteFrom: null }))
  })

  it('lets a scheduled session take a start-based deadline through its reduced edit body', async () => {
    const session = { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *' }
    const wrapper = mount(EditSessionDialog, { props: { session, projects: [] }, ...mountOptions })
    await flushPromises()
    await wrapper.get('[data-auto-delete-toggle]').trigger('click')
    expect(wrapper.get('[data-auto-delete-from="lastActivity"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-auto-delete-amount]').setValue('1')
    await wrapper.get('[data-auto-delete-unit="days"]').trigger('click')
    await wrapper.get('[data-submit]').trigger('click')
    const body = mocks.api.updateSession.mock.calls[0][1]
    expect(body).toMatchObject({ autoDeleteAfterSeconds: 86400, autoDeleteFrom: 'start' })
    expect(body).not.toHaveProperty('image')
  })

  it('duplicates with the source setting prefilled and sends 0 when cleared', async () => {
    const session = { ...baseSession, autoDeleteAfterSeconds: 43200, autoDeleteFrom: 'lastActivity' }
    const wrapper = mount(DuplicateSessionDialog, { props: { session, projects: [] } })
    await flushPromises()
    expect(wrapper.get('[data-auto-delete-amount]').element.value).toBe('12')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.duplicateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ autoDeleteAfterSeconds: 43200, autoDeleteFrom: 'lastActivity' }))

    mocks.api.duplicateSession.mockClear()
    await wrapper.get('[data-auto-delete-toggle]').trigger('click')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.duplicateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ autoDeleteAfterSeconds: 0 }))
  })
})

// The page's one clock starts with the first user and stops with the last.
enableAutoUnmount(afterEach)

describe('the deadline of a session', () => {
  beforeEach(() => vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] }))
  afterEach(() => vi.useRealTimers())

  const stubs = { TerminalPane: true, ShareSessionDialog: true, SessionWorkspace: SessionWorkspaceStub }
  const deadline = (left, days = 3) => ({ autoDeleteAfterSeconds: days * 86400, autoDeleteFrom: 'lastActivity', expiresAt: inMs(left) })

  it('is in the session\'s menu, marked once it is near', () => {
    const far = mount(TerminalView, { props: { session: { ...baseSession, ...deadline(71 * 3600e3) } }, global: { stubs } })
    expect(far.get('[data-expires-at]').text()).toBe('Deletes in 2 d 23 h (3 days after the last activity)')
    expect(far.get('[data-expires-at]').classes()).not.toContain('soon')
    const near = mount(TerminalView, { props: { session: { ...baseSession, ...deadline(5 * 3600e3) } }, global: { stubs } })
    expect(near.get('[data-expires-at]').classes()).toContain('soon')
    const kept = mount(TerminalView, { props: { session: baseSession }, global: { stubs } })
    expect(kept.find('[data-expires-at]').exists()).toBe(false)
  })

  it('takes a line in the sidebar only when it is near; the tooltip and All sessions always name it', () => {
    const sessions = [
      { ...baseSession, id: 'a', title: 'Soon', phase: 'Running', ...deadline(5.5 * 3600e3) },
      { ...baseSession, id: 'b', title: 'Later', phase: 'Running', ...deadline(71 * 3600e3) },
      { ...baseSession, id: 'c', title: 'Kept', phase: 'Running' }
    ]
    const list = mount(SessionList, { props: { sessions, active: null } })
    expect(list.findAll('[data-expires-at]').map(line => line.text())).toEqual(['Deletes in 5 h'])
    const tooltips = list.findAll('[data-session-pick]').map(button => button.attributes('title'))
    expect(tooltips[1]).toContain('Deletes in 2 d 23 h (3 days after the last activity)')
    expect(tooltips[2]).not.toContain('Deletes')

    const view = mount(SessionsView, { props: { sessions, projects: [] } })
    expect(view.findAll('[data-expires-at]').map(b => [b.text(), b.classes().includes('soon')])).toEqual([
      ['Deletes in 5 h (3 days after the last activity)', true], ['Deletes in 2 d 23 h (3 days after the last activity)', false]])
  })

  it('appears by itself when the time comes, and goes away when the session is used', async () => {
    const session = { ...baseSession, id: 'a', phase: 'Running', ...deadline(18 * 3600e3 + 20e3) }
    const list = mount(SessionList, { props: { sessions: [session], active: null } })
    expect(list.find('[data-expires-at]').exists()).toBe(false)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(list.get('[data-expires-at]').text()).toBe('Deletes in 17 h')
    await list.setProps({ sessions: [{ ...session, ...deadline(72 * 3600e3) }] })
    expect(list.find('[data-expires-at]').exists()).toBe(false)
  })
})
