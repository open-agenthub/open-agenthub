// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import TerminalView from './TerminalView.vue'
import SessionList from './SessionList.vue'
import SessionsView from './SessionsView.vue'
import NewSessionDialog from './NewSessionDialog.vue'
import EditSessionDialog from './EditSessionDialog.vue'
import { sessionMatches } from '../lib/text.js'

const mocks = vi.hoisted(() => ({
  api: {
    getTranscript: vi.fn().mockResolvedValue(''),
    getConversation: vi.fn().mockResolvedValue({ source: 'scrollback', entries: [], text: '', nextOffset: 0, length: 0 }),
    listPermissions: vi.fn().mockResolvedValue([]),
    listSessionMessages: vi.fn().mockResolvedValue([]),
    sendSessionMessage: vi.fn(),
    checkRunStop: vi.fn(),
    stopRun: vi.fn(),
    decidePermission: vi.fn(),
    createSession: vi.fn(),
    updateSession: vi.fn(),
    getCredentialStatus: vi.fn(),
    getAllowedAgents: vi.fn(),
    mcpServers: vi.fn()
  },
  config: { gitEnabled: false }
}))

vi.mock('../api.js', () => ({
  api: mocks.api,
  config: mocks.config,
  getSharedTranscript: vi.fn().mockResolvedValue(''),
  getSharedConversation: vi.fn().mockResolvedValue({ source: 'scrollback', entries: [], text: '', nextOffset: 0, length: 0 })
}))

const session = (extra = {}) => ({ id: 's1', title: 'Coder', phase: 'Running', mode: 'Interactive', ...extra })
const message = (extra = {}) => ({
  id: 'm1', from: 'rev-1', fromTitle: 'Code Reviewer', body: 'Please fix MR 42',
  createdAt: '2026-09-20T10:00:00Z', deliveredAt: null, ...extra
})

function mountTerminal(props = {}) {
  return mount(TerminalView, {
    props: { session: session(), ...props },
    global: { stubs: { TerminalPane: true, ShareSessionDialog: true } }
  })
}

// Messages live behind ✉ in the session menu (#551); nothing about them is drawn over the terminal.
async function openPanel(wrapper) {
  await wrapper.get('[data-session-menu-toggle]').trigger('click')
  await wrapper.get('[data-send-message-toggle]').trigger('click')
  return wrapper.get('[data-send-message]')
}

describe('fleet messages panel in the session view', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.listPermissions.mockResolvedValue([])
    mocks.api.listSessionMessages.mockResolvedValue([])
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())

  it('keeps Signal delivery personal and distinguishes an unknown outcome', async () => {
    const current = session({ signalNotice: 'failed-question', accessRole: 'Collaborator', canWrite: true })
    const wrapper = mountTerminal({ session: current })
    const notice = wrapper.get('[data-signal-notice]')
    expect(notice.text()).toContain('Signal couldn’t deliver this question to you')
    await wrapper.setProps({ session: { ...current, signalNotice: 'unknown' } })
    expect(notice.text()).toContain('unconfirmed')
    await wrapper.setProps({ session: { ...current, accessRole: 'Viewer', canWrite: false } })
    expect(notice.text()).toBe('')
    await wrapper.setProps({ session: current, sharedToken: 'link' })
    expect(notice.text()).toBe('')
    await wrapper.setProps({ session: session(), sharedToken: null })
    expect(notice.text()).toBe('')
  })

  it('shows undelivered messages with sender and body', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([message()])
    const wrapper = mountTerminal()
    await flushPromises()
    await openPanel(wrapper)

    const banner = wrapper.get('[data-agent-message]')
    expect(banner.text()).toContain('Message from agent “Code Reviewer”')
    expect(banner.text()).toContain('Please fix MR 42')
  })

  it('labels messages without a sender session as external', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([message({ from: null, fromTitle: null })])
    const wrapper = mountTerminal()
    await flushPromises()
    await openPanel(wrapper)

    expect(wrapper.get('[data-agent-message]').text()).toContain('Message from outside this project')
  })

  it('hides messages the agent already picked up from its inbox', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([
      message(),
      message({ id: 'm2', body: 'old task', deliveredAt: '2026-09-20T10:01:00Z' })
    ])
    const wrapper = mountTerminal()
    await flushPromises()
    await openPanel(wrapper)

    expect(wrapper.findAll('[data-agent-message]')).toHaveLength(1)
    expect(wrapper.text()).not.toContain('old task')
  })

  it('dismisses a message locally without consuming the inbox', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([message()])
    const wrapper = mountTerminal()
    await flushPromises()
    await openPanel(wrapper)

    await wrapper.get('[data-dismiss-message]').trigger('click')

    expect(wrapper.find('[data-agent-message]').exists()).toBe(false)
    // A later poll returning the same undelivered message keeps it dismissed.
    await vi.advanceTimersByTimeAsync(4000)
    await flushPromises()
    expect(wrapper.find('[data-agent-message]').exists()).toBe(false)
  })

  it('draws nothing over the terminal and counts the open messages on the button', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([
      message(),
      message({ id: 'm2', body: 'second' }),
      message({ id: 'm3', body: 'done already', deliveredAt: '2026-09-20T10:01:00Z' })
    ])
    const wrapper = mountTerminal()
    await flushPromises()

    expect(wrapper.find('[data-agent-message]').exists()).toBe(false)
    expect(wrapper.get('[data-message-badge]').text()).toBe('2')

    const panel = await openPanel(wrapper)
    expect(panel.findAll('[data-agent-message]')).toHaveLength(2)
    expect(panel.get('[data-messages-count]').text()).toBe('2 open')

    await panel.findAll('[data-dismiss-message]')[0].trigger('click')
    expect(wrapper.get('[data-message-badge]').text()).toBe('1')
    await panel.findAll('[data-dismiss-message]')[0].trigger('click')
    expect(wrapper.find('[data-message-badge]').exists()).toBe(false)
    expect(panel.get('[data-messages-empty]').exists()).toBe(true)
  })

  it('clamps a long message to three lines until it is expanded', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([
      message({ id: 'long', body: 'line 1\nline 2\nline 3\nline 4\nline 5' }),
      message({ id: 'short', body: 'just this' })
    ])
    const wrapper = mountTerminal()
    await flushPromises()
    const panel = await openPanel(wrapper)

    const tiles = panel.findAll('[data-agent-message]')
    expect(tiles[0].get('[data-message-body]').classes()).toContain('clamped')
    expect(tiles[0].get('[data-message-expand]').text()).toBe('Show more')
    expect(tiles[1].find('[data-message-expand]').exists()).toBe(false)

    await tiles[0].get('[data-message-expand]').trigger('click')
    expect(tiles[0].get('[data-message-body]').classes()).not.toContain('clamped')
    expect(tiles[0].get('[data-message-expand]').text()).toBe('Show less')
    expect(tiles[0].get('[data-message-expand]').attributes('aria-expanded')).toBe('true')
  })

  it('polls messages alongside permissions but not for shared links or viewers', async () => {
    mountTerminal()
    await flushPromises()
    expect(mocks.api.listSessionMessages).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(4000)
    expect(mocks.api.listSessionMessages).toHaveBeenCalledTimes(2)

    mocks.api.listSessionMessages.mockClear()
    const shared = mountTerminal({ sharedToken: 'tok' })
    await flushPromises()
    expect(mocks.api.listSessionMessages).not.toHaveBeenCalled()
    shared.unmount()

    const viewer = mountTerminal({ session: session({ accessRole: 'Viewer' }) })
    await flushPromises()
    expect(mocks.api.listSessionMessages).not.toHaveBeenCalled()
    viewer.unmount()
  })
})

describe('priority messages in the session view', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.listPermissions.mockResolvedValue([])
    mocks.api.listSessionMessages.mockResolvedValue([])
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-20T10:10:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  it('marks an undelivered priority message as waiting in the inbox', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([message({ priority: true })])
    const wrapper = mountTerminal()
    await flushPromises()
    await openPanel(wrapper)

    const banner = wrapper.get('[data-agent-message]')
    expect(banner.attributes('data-priority')).toBe('true')
    expect(banner.text()).toContain('Priority message from agent “Code Reviewer”')
    expect(banner.get('[data-message-delivery]').text()).toBe('not yet received by the agent')
  })

  // #186: a message the agent received — through the mod, typed in, or read from its inbox — is
  // no longer open, however recently it arrived; the badge counts only what still waits.
  it('lists only messages the agent has not received yet', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([
      message({ id: 'fresh', priority: true, interrupt: true, deliveredAt: '2026-09-20T10:09:58Z', deliveredVia: 'injected' }),
      message({ id: 'mod', priority: true, deliveredAt: '2026-09-20T10:09:59Z', deliveredVia: 'mod' }),
      message({ id: 'plain-read', deliveredAt: '2026-09-20T10:09:30Z', deliveredVia: 'inbox' }),
      message({ id: 'waiting' })
    ])
    const wrapper = mountTerminal()
    await flushPromises()
    expect(wrapper.get('[data-message-badge]').text()).toBe('1')
    await openPanel(wrapper)

    const banners = wrapper.findAll('[data-agent-message]')
    expect(banners).toHaveLength(1)
    expect(banners[0].text()).toContain('Message from agent “Code Reviewer”')
    expect(banners[0].text()).not.toContain('Priority')
  })

  it('a plain message has no priority marker', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([message()])
    const wrapper = mountTerminal()
    await flushPromises()
    await openPanel(wrapper)

    const banner = wrapper.get('[data-agent-message]')
    expect(banner.attributes('data-priority')).toBeUndefined()
    expect(banner.text()).toContain('Message from')
    expect(banner.text()).not.toContain('Priority')
  })
})

describe('messaging the agent from the session view', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.listPermissions.mockResolvedValue([])
    mocks.api.listSessionMessages.mockResolvedValue([])
    mocks.api.sendSessionMessage.mockResolvedValue({ id: 'm-9', to: 's1', deliveredVia: 'injected' })
  })

  it('sends the text with the priority and interrupt flags, interrupt implying priority', async () => {
    const wrapper = mountTerminal()
    await flushPromises()
    expect(wrapper.find('[data-send-message]').exists()).toBe(false)

    await wrapper.get('[data-send-message-toggle]').trigger('click')
    const card = wrapper.get('[data-send-message]')
    const status = card.get('[data-send-message-note][role=status]').element
    expect(status.textContent).toBe('')
    await card.get('[data-send-message-priority]').setValue(false)
    await card.get('[data-send-message-interrupt]').setValue(true)
    expect(card.get('[data-send-message-priority]').element.checked).toBe(true)
    await card.get('[data-send-message-text]').setValue('  Stop and look at MR 42  ')
    await card.get('[data-send-message-submit]').trigger('click')
    await flushPromises()

    expect(mocks.api.sendSessionMessage).toHaveBeenCalledWith('s1', {
      body: 'Stop and look at MR 42', priority: true, interrupt: true
    })
    expect(wrapper.get('[data-send-message-note]').element).toBe(status)
    expect(status.textContent).toBe('Sent to the running session.')
    expect(wrapper.get('[data-send-message-text]').element.value).toBe('')
    // The banner list is refreshed so the pushed message shows up at once.
    expect(mocks.api.listSessionMessages).toHaveBeenCalledTimes(2)
  })

  it('tells the person when the message only reached the inbox', async () => {
    mocks.api.sendSessionMessage.mockResolvedValue({ id: 'm-9', to: 's1', deliveredVia: 'inbox', reason: 'non_interactive' })
    const wrapper = mountTerminal()
    await flushPromises()

    await wrapper.get('[data-send-message-toggle]').trigger('click')
    await wrapper.get('[data-send-message-text]').setValue('later please')
    await wrapper.get('[data-send-message-submit]').trigger('click')
    await flushPromises()

    expect(mocks.api.sendSessionMessage).toHaveBeenCalledWith('s1', { body: 'later please', priority: true, interrupt: false })
    expect(wrapper.get('[data-send-message-note]').text()).toBe('Waiting. The agent reads it when it next checks its messages.')
  })

  const openForm = async extra => {
    const wrapper = mountTerminal({ session: session(extra) })
    await flushPromises()
    await wrapper.get('[data-send-message-toggle]').trigger('click')
    return wrapper
  }
  const stopButton = wrapper => wrapper.findAll('button').find(button => button.text() === 'Stop run')
  const write = async (wrapper, text) => {
    await wrapper.get('[data-send-message-text]').setValue(text)
    await wrapper.get('[data-send-message-submit]').trigger('click')
    await flushPromises()
  }

  it('clears the previous status before the same delivery notice arrives again', async () => {
    const wrapper = await openForm({ agent: 'Claude' })
    const result = { deliveredVia: 'injected' }
    mocks.api.sendSessionMessage.mockResolvedValueOnce(result)
    await write(wrapper, 'first')
    const status = wrapper.get('[data-send-message-note]')
    expect(status.text()).toBe('Sent to the running session.')
    let finish
    mocks.api.sendSessionMessage.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await write(wrapper, 'second')
    expect(status.text()).toBe('')
    finish(result)
    await flushPromises()
    expect(status.text()).toBe('Sent to the running session.')
  })

  for (const agent of ['Codex', 'Cursor', 'OpenClaw', 'OpenCode']) {
    for (const mode of ['Autonomous', 'Scheduled']) {
      it(`offers an unattended ${agent} run (${mode}) only the plain message`, async () => {
        mocks.api.sendSessionMessage.mockResolvedValue({ id: 'm-9', to: 's1', deliveredVia: 'inbox', reason: 'not_priority' })
        const wrapper = await openForm({ mode, agent })
        expect(wrapper.find('[data-send-message-priority]').exists()).toBe(false)
        expect(wrapper.find('[data-send-message-interrupt]').exists()).toBe(false)
        expect(wrapper.get('[data-send-message-unattended]').text().replace(/\s+/g, ' ')).toBe('This run works without a person. '
          + 'It sees the message only if it checks its messages. To stop it, choose Stop run in the chat.')
        expect(stopButton(wrapper)).toBeTruthy()

        await write(wrapper, 'use the other branch')
        expect(mocks.api.sendSessionMessage).toHaveBeenCalledWith('s1', { body: 'use the other branch', priority: false, interrupt: false })
        expect(wrapper.get('[data-send-message-note]').text()).toBe('Sent.')
      })
    }
  }

  it('keeps both options for an unattended Claude run and says so when it could not take the message', async () => {
    const wrapper = await openForm({ mode: 'Autonomous', agent: 'Claude' })
    expect(wrapper.get('[data-send-message-unattended]').text()).toMatch(/^This run works without a person\.\s+To stop it, choose Stop run in the chat\.$/)
    await wrapper.get('[data-send-message-interrupt]').setValue(true)
    await write(wrapper, 'look here')
    expect(mocks.api.sendSessionMessage).toHaveBeenCalledWith('s1', { body: 'look here', priority: true, interrupt: true })
    expect(wrapper.get('[data-send-message-note]').text()).toBe('Sent to the running session.')

    mocks.api.sendSessionMessage.mockResolvedValue({ id: 'm-9', to: 's1', deliveredVia: 'inbox', reason: 'non_interactive', note: 'Nothing was stopped.' })
    await write(wrapper, 'look here again')
    expect(wrapper.get('[data-send-message-note]').text()).toBe('Nothing was stopped.')
  })

  // The form tells how to stop the run. Who cannot send a message gets no advice either.
  it.each([['Collaborator', {}, false], ['Viewer', {}, false], ['Owner', { sharedToken: 'token' }, false], ['Owner', {}, true]])(
    'the form of an unattended run is only for who manages the session: %s %o', async (accessRole, props, offered) => {
      const wrapper = mountTerminal({ session: session({ mode: 'Autonomous', agent: 'Codex', accessRole }), ...props })
      await flushPromises()
      const toggle = wrapper.find('[data-send-message-toggle]')
      expect(toggle.exists()).toBe(offered)
      if (offered) await toggle.trigger('click')
      expect(wrapper.find('[data-send-message-form]').exists()).toBe(offered)
      expect(wrapper.text().includes('To stop it')).toBe(offered)
    })

  // Where the button is not there: the run has not started, waits for its files, or was stopped.
  it.each([
    ['Autonomous', { phase: 'Pending' }, 'To stop it, pause or delete the session.'],
    ['Autonomous', { waitingForFiles: true }, 'To stop it, pause or delete the session.'],
    ['Autonomous', { stoppedBy: 'alice' }, ''],
    ['Autonomous', { uiMode: 'chat', agent: 'Claude' }, 'To stop it, pause or delete the session.'],
    // A routine's run cannot be paused, and deleting it would delete the routine.
    ['Scheduled', { waitingForFiles: true }, '']
  ])('names no button that is not there: %s %o', async (mode, state, advice) => {
    const wrapper = await openForm({ mode, agent: 'Codex', ...state })
    const text = wrapper.get('[data-send-message-unattended]').text().replace(/\s+/g, ' ')
    expect(text.includes('To stop it')).toBe(!!advice)
    expect(text).toContain(advice)
    expect(text).not.toContain('Stop run')
    expect(stopButton(wrapper)).toBeFalsy()
  })

  it.each([
    ['Autonomous', { updateRuntime: true }, 'To stop it, pause or delete the session.'],
    ['Scheduled', { updateRuntime: true }, ''],
    ['Autonomous', { launch: 'job-1', pod: 'pod-1' }, ''],
    ['Scheduled', { launch: 'job-1', pod: 'pod-1' }, '']
  ])('follows the button after it was pressed: %s %o', async (mode, target, advice) => {
    mocks.api.checkRunStop.mockResolvedValue(target)
    mocks.api.stopRun.mockResolvedValue(null)
    const wrapper = await openForm({ mode, agent: 'Codex' })
    const hint = () => wrapper.get('[data-send-message-unattended]').text().replace(/\s+/g, ' ')
    expect(hint()).toContain('choose Stop run in the chat')
    await stopButton(wrapper).trigger('click')
    await flushPromises()
    document.querySelector('dialog button[type=submit]')?.click()
    await flushPromises()
    expect(mocks.api.stopRun).toHaveBeenCalledTimes(target.updateRuntime ? 0 : 1)
    expect(stopButton(wrapper)).toBeFalsy()
    expect(hint()).not.toContain('Stop run')
    expect(hint().includes('To stop it')).toBe(!!advice)
    expect(hint()).toContain(advice)
  })

  it('says nothing about an unattended run in an interactive session', async () => {
    const wrapper = await openForm({ agent: 'Codex' })
    expect(wrapper.find('[data-send-message-unattended]').exists()).toBe(false)
    expect(wrapper.find('[data-send-message-interrupt]').exists()).toBe(true)
  })

  it.each([
    [false, false, 'Queued.'],
    [true, false, 'may finish a running tool'],
    [true, true, 'Interruption requested.']
  ])('explains a mod handoff with priority %s and interrupt %s', async (priority, interrupt, hint) => {
    mocks.api.sendSessionMessage.mockResolvedValue({ id: 'm-9', deliveredVia: 'mod' })
    const wrapper = await openForm({ agent: 'Claude' })
    await wrapper.get('[data-send-message-priority]').setValue(priority)
    await wrapper.get('[data-send-message-interrupt]').setValue(interrupt)
    await write(wrapper, 'review')
    expect(wrapper.get('[data-send-message-note]').text()).toContain(hint)
  })

  it('says a message for the next turn waits for the running one to end', async () => {
    mocks.api.sendSessionMessage.mockResolvedValue({ id: 'm-9', to: 's1', deliveredVia: 'next_turn' })
    const wrapper = mountTerminal()
    await flushPromises()

    await wrapper.get('[data-send-message-toggle]').trigger('click')
    await wrapper.get('[data-send-message-text]').setValue('when you are done')
    await wrapper.get('[data-send-message-submit]').trigger('click')
    await flushPromises()

    expect(wrapper.get('[data-send-message-note]').text()).toBe('Waiting for the next turn or an inbox check.')
  })

  it('offers the panel to managers only, and the send form only while the session is live', async () => {
    const stopped = mountTerminal({ session: session({ phase: 'Succeeded' }) })
    await flushPromises()
    // A finished session still has an inbox worth reading, but no pod to push a message into.
    const panel = await openPanel(stopped)
    expect(panel.find('[data-send-message-form]').exists()).toBe(false)
    expect(panel.get('[data-messages-empty]').exists()).toBe(true)
    stopped.unmount()

    const shared = mountTerminal({ sharedToken: 'tok' })
    await flushPromises()
    expect(shared.find('[data-send-message-toggle]').exists()).toBe(false)
    shared.unmount()

    const viewer = mountTerminal({ session: session({ accessRole: 'Viewer' }) })
    await flushPromises()
    expect(viewer.find('[data-send-message-toggle]').exists()).toBe(false)
  })
})

describe('agent descriptions in the session lists', () => {
  it('sidebar rows keep to one line and name the description in the tooltip (#783)', () => {
    const wrapper = mount(SessionList, {
      props: {
        sessions: [
          session({ description: 'Implements tasks from the reviewer' }),
          session({ id: 's2', title: 'Bare', description: null })
        ]
      }
    })

    expect(wrapper.find('[data-session-description]').exists()).toBe(false)
    const [described, bare] = wrapper.findAll('[data-session-pick]')
    expect(described.attributes('title')).toContain('Implements tasks from the reviewer')
    expect(bare.attributes('title')).toMatch(/^Bare\n/)
  })

  it('sessions page rows show the description under the title', () => {
    const wrapper = mount(SessionsView, {
      props: {
        sessions: [session({ projectId: 'p1', description: 'Watches the issue tracker' })],
        projects: [{ id: 'p1', name: 'Fleet', sortOrder: 0 }]
      }
    })

    expect(wrapper.get('[data-session-description]').text()).toBe('Watches the issue tracker')
  })

  it('free-text search matches the description', () => {
    const agent = session({ description: 'Reviews merge requests' })
    expect(sessionMatches(agent, 'merge requests')).toBe(true)
    expect(sessionMatches(agent, 'nonsense')).toBe(false)
  })
})

describe('agent description in the session dialogs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.getCredentialStatus.mockResolvedValue({})
    mocks.api.getAllowedAgents.mockResolvedValue({ agents: ['Claude'] })
    mocks.api.mcpServers.mockResolvedValue([])
    mocks.api.createSession.mockResolvedValue({ id: 'new' })
    mocks.api.updateSession.mockResolvedValue({ id: 's1' })
  })

  const stubs = { global: { stubs: { RepoPicker: { template: '<div />' } } } }

  it('sends the description when creating a session', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...stubs })
    await flushPromises()
    await wrapper.get('[data-description]').setValue('  Reviews merge requests ')
    await wrapper.get('[data-submit]').trigger('click')

    expect(mocks.api.createSession.mock.lastCall[0]).toEqual(expect.objectContaining({
      description: 'Reviews merge requests'
    }))
  })

  it('omits an empty description on create and clears it on edit', async () => {
    const create = mount(NewSessionDialog, { props: { projects: [] }, ...stubs })
    await flushPromises()
    await create.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0].description).toBeNull()

    const edit = mount(EditSessionDialog, {
      props: {
        projects: [],
        session: {
          id: 's1', title: 'Coder', mode: 'Interactive', agent: 'Claude', authMode: 'Subscription',
          description: 'stale text', policy: { allowedTools: [], allowedMcpTools: [], allowedCommands: [] },
          repos: [], cpu: '500m', memory: '1Gi'
        }
      },
      ...stubs
    })
    await flushPromises()
    expect(edit.get('[data-description]').element.value).toBe('stale text')
    await edit.get('[data-description]').setValue('')
    await edit.get('[data-submit]').trigger('click')

    expect(mocks.api.updateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ description: '' }))
  })
})
