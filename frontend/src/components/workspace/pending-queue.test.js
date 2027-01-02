// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, onMounted } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { SessionWorkspaceStub } from './session-workspace-stub.js'
import TerminalView from '../TerminalView.vue'
import { draftAttachments, failSend, heldQueues, setQueue, beginSend, endSend, workspaceQueues, sendErrors, sending, workspaceDrafts, workspaceSent } from '../../lib/session-drafts.js'

// #153: sent and fleet messages the agent has not taken yet are shown below the conversation.
const mocks = vi.hoisted(() => ({
  api: { getConversation: vi.fn(), listPermissions: vi.fn().mockResolvedValue([]), listSessionMessages: vi.fn().mockResolvedValue([]), pushSessionMessage: vi.fn() },
  send: vi.fn(), interruptQueue: vi.fn(), status: null
}))
vi.mock('../../api.js', () => ({ api: mocks.api, getSharedConversation: vi.fn() }))
vi.mock('../../lib/mermaid.js', () => ({ renderMermaidBlocks: vi.fn() }))

const session = { id: 's1', agent: 'Claude', title: 'Build', phase: 'Running', mode: 'Interactive', accessRole: 'Owner' }
const page = entries => ({ source: 'native', entries, text: '', offset: 0, nextOffset: entries.length, length: entries.length })
const wrappers = []
function view(extra = {}) {
  const wrapper = mount(TerminalView, {
    props: { session: { ...session, ...extra }, initialUi: 'workspace' },
    global: { stubs: {
      SessionWorkspace: SessionWorkspaceStub, ShareSessionDialog: true,
      TerminalPane: defineComponent({
        emits: ['status'],
        setup(_props, { emit, expose }) {
          expose({ submitMessage: mocks.send, interruptAgent: vi.fn(), interruptQueue: mocks.interruptQueue })
          mocks.status = value => emit('status', value)
          onMounted(() => emit('status', 'connected'))
          return () => null
        }
      })
    } }
  })
  wrappers.push(wrapper)
  return wrapper
}
const poll = () => new Promise(resolve => setTimeout(resolve, 1100))
async function send(wrapper, text) {
  await wrapper.get('[data-workspace-composer] textarea').setValue(text)
  await wrapper.get('[data-workspace-composer]').trigger('submit')
  await flushPromises()
}
beforeEach(() => {
  heldQueues.clear()
  draftAttachments.clear()
  workspaceQueues.clear()
  workspaceDrafts.clear()
  sending.clear()
  sendErrors.clear()
  workspaceSent.clear()
  vi.clearAllMocks()
  mocks.send.mockResolvedValue(undefined)
  mocks.api.listSessionMessages.mockResolvedValue([])
  mocks.api.getConversation.mockResolvedValue(page([{ role: 'user', text: 'Build it' }, { role: 'assistant', text: 'Working on it' }]))
})
afterEach(() => { wrappers.splice(0).forEach(wrapper => wrapper.unmount()) })

describe('pending queue below the conversation', () => {
  it('shows a sent message as pending until the CLI takes it, then only in the conversation', async () => {
    const wrapper = view()
    await flushPromises()
    await send(wrapper, 'Also update the docs')
    const pending = wrapper.get('[data-pending-message]')
    expect(pending.attributes('data-pending-kind')).toBe('sent')
    expect(pending.text()).toContain('Also update the docs')
    expect(pending.text()).toContain('waiting for the agent to take it')
    // #147: a pending entry says when it was sent.
    expect(Date.now() - new Date(pending.get('[data-message-time]').attributes('datetime')).getTime()).toBeLessThan(60000)

    mocks.api.getConversation.mockResolvedValue(page([{ role: 'user', text: 'Build it' }, { role: 'assistant', text: 'Working on it' },
      { role: 'user', text: 'Also update the docs' }]))
    await poll()
    await flushPromises()
    expect(wrapper.find('[data-pending-message]').exists()).toBe(false)
    expect(wrapper.findAll('[data-workspace-role=user]').some(el => el.text().includes('Also update the docs'))).toBe(true)
  })

  // #452: what the owner saw — the agent's terminal had taken the message, the Workspace still
  // said "waiting" — with Codex's own record of it (outer whitespace dropped) and the agent
  // socket dropping and coming back in between, without a reload.
  it('a message Codex recorded trimmed leaves the queue, across a dropped and restored agent socket', async () => {
    const wrapper = view()
    await flushPromises()
    await send(wrapper, 'Also update the docs\n')
    expect(wrapper.get('[data-pending-message]').text()).toContain('waiting for the agent to take it')

    mocks.status('disconnected')
    mocks.api.getConversation.mockRejectedValue(new Error('Failed to fetch'))
    await poll()
    await flushPromises()
    expect(wrapper.find('[data-pending-message]').exists()).toBe(true)

    mocks.status('connected')
    mocks.api.getConversation.mockResolvedValue(page([{ role: 'user', text: 'Build it' }, { role: 'assistant', text: 'Working on it' },
      { role: 'user', text: 'Also update the docs' }, { role: 'assistant', text: 'Docs updated' }]))
    await poll()
    await flushPromises()
    expect(wrapper.find('[data-pending-message]').exists()).toBe(false)
    expect(wrapper.findAll('[data-workspace-role=assistant]').some(el => el.text().includes('Docs updated'))).toBe(true)
  })

  it('does not follow a slash command, which no transcript records', async () => {
    const wrapper = view()
    await flushPromises()
    await send(wrapper, '/model')
    expect(wrapper.find('[data-pending-message]').exists()).toBe(false)
  })

  it('a pending entry can be dismissed, and is kept per session across remounts', async () => {
    const first = view()
    await flushPromises()
    await send(first, 'Keep me')
    first.unmount()
    const second = view()
    await flushPromises()
    expect(second.get('[data-pending-message]').text()).toContain('Keep me')
    await second.get('[data-pending-dismiss]').trigger('click')
    expect(second.find('[data-pending-message]').exists()).toBe(false)
    expect(workspaceSent.has('s1')).toBe(false)
    second.unmount()
    const third = view()
    await flushPromises()
    expect(third.get('[data-message-queue]').text()).toContain('0')
  })

  it('shows an undelivered fleet message as pending and a delivered one as a received message (#186)', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([
      { id: 'm1', from: 'abc123', fromTitle: 'Code Reviewer', body: 'Look at MR 42', createdAt: '2026-10-18T10:00:00Z', deliveredAt: null, priority: false, interrupt: false, deliveredVia: null }
    ])
    const wrapper = view()
    await flushPromises()
    const pending = wrapper.get('[data-pending-message]')
    expect(pending.attributes('data-pending-kind')).toBe('fleet')
    expect(pending.text()).toContain('Message from agent “Code Reviewer”')
    expect(pending.text()).toContain('not yet received by the agent')
    expect(pending.get('[data-message-time]').attributes('datetime')).toBe('2026-10-18T10:00:00.000Z')

    mocks.api.listSessionMessages.mockResolvedValue([
      { id: 'm1', from: 'abc123', fromTitle: 'Code Reviewer', body: 'Look at MR 42', createdAt: '2026-10-18T10:00:00Z', deliveredAt: '2026-10-18T10:00:05Z', priority: false, interrupt: false, deliveredVia: 'mod' }
    ])
    mocks.api.getConversation.mockResolvedValue(page([{ role: 'user', text: 'Build it' },
      { role: 'user', text: '[AgentHub message from agent "Code Reviewer" (abc123)]\nLook at MR 42', at: '2026-10-18T10:00:06Z' }]))
    await new Promise(resolve => setTimeout(resolve, 4100))
    await flushPromises()
    expect(wrapper.find('[data-pending-message]').exists()).toBe(false)
    const received = wrapper.get('[data-workspace-role=fleet]')
    expect(received.text()).toContain('Message from agent “Code Reviewer”')
    expect(received.text()).toContain('Look at MR 42')
    expect(received.get('[data-message-time]').attributes('datetime')).toBe('2026-10-18T10:00:06.000Z')
  }, 10000)

  // #1179: an unattended run refuses both, except Claude's.
  it.each([['Codex', 'Autonomous', false], ['OpenCode', 'Scheduled', false], ['Claude', 'Autonomous', true], ['Codex', 'Interactive', true]])(
    'a waiting message of a %s session (%s) can be pushed: %s', async (agent, mode, offered) => {
      mocks.api.listSessionMessages.mockResolvedValue([{ id: 'm1', from: 'abc123', fromTitle: 'Code Reviewer', body: 'Look at MR 42', createdAt: '2026-10-18T10:00:00Z', deliveredAt: null }])
      mocks.api.pushSessionMessage.mockResolvedValue({ id: 'm1', to: 's1', deliveredVia: 'inbox', reason: 'non_interactive', note: 'Nothing was stopped.' })
      const wrapper = view({ agent, mode })
      await flushPromises()
      const row = wrapper.get('[data-pending-message]')
      expect(row.find('[data-pending-send-now]').exists()).toBe(offered)
      expect(row.find('[data-pending-interrupt]').exists()).toBe(offered)
      if (!offered) return
      await row.get('[data-pending-interrupt]').trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-pending-message]').text()).toContain('Nothing was stopped.')
    })

  // #261: "Send now" for a waiting message.
  it('pushes a waiting fleet message as priority, interrupting only when asked', async () => {
    const waiting = { id: 'm1', from: 'abc123', fromTitle: 'Code Reviewer', body: 'Look at MR 42', createdAt: '2026-10-18T10:00:00Z', deliveredAt: null, priority: false, interrupt: false, deliveredVia: null }
    mocks.api.listSessionMessages.mockResolvedValue([waiting])
    mocks.api.pushSessionMessage.mockResolvedValue({ id: 'm1', to: 's1', deliveredVia: 'inbox', reason: 'session_not_running' })
    const wrapper = view()
    await flushPromises()
    await wrapper.get('[data-pending-message] [data-pending-interrupt]').trigger('click')
    await flushPromises()
    expect(mocks.api.pushSessionMessage).toHaveBeenCalledWith('s1', 'm1', { interrupt: true })
    expect(wrapper.get('[data-pending-message]').text()).toContain('keeps waiting')

    mocks.api.pushSessionMessage.mockResolvedValue({ deliveredVia: 'inbox', reason: 'dialog_open' })
    await wrapper.get('[data-pending-message] [data-pending-interrupt]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-pending-message]').text()).toContain('Answer the open dialog in the session first.')

    // Delivered, the entry leaves with the refresh that follows the push.
    mocks.api.pushSessionMessage.mockResolvedValue({ id: 'm1', to: 's1', deliveredVia: 'injected' })
    mocks.api.listSessionMessages.mockResolvedValue([{ ...waiting, deliveredAt: '2026-10-18T10:00:05Z', deliveredVia: 'injected' }])
    await wrapper.get('[data-pending-message] [data-pending-send-now]').trigger('click')
    await flushPromises()
    expect(mocks.api.pushSessionMessage).toHaveBeenLastCalledWith('s1', 'm1', { interrupt: false })
    expect(wrapper.find('[data-pending-message]').exists()).toBe(false)
    expect(mocks.interruptQueue).not.toHaveBeenCalled()
  })

  it('offers only to interrupt for a sent message, which the CLI already holds', async () => {
    const wrapper = view()
    await flushPromises()
    await send(wrapper, 'Also update the docs')
    const pending = wrapper.get('[data-pending-message]')
    expect(pending.find('[data-pending-send-now]').exists()).toBe(false)
    await pending.get('[data-pending-interrupt]').trigger('click')
    expect(mocks.interruptQueue).toHaveBeenCalledTimes(1)
    expect(mocks.api.pushSessionMessage).not.toHaveBeenCalled()
    expect(mocks.send).toHaveBeenCalledTimes(1)
  })
})

describe('message queue dialog', () => {
  const waiting = { id: 'one', body: 'Review the migration', createdAt: '2025-01-03T11:00:00Z' }
  async function open(wrapper) {
    await flushPromises()
    await wrapper.get('[data-session-menu-toggle]').trigger('click')
    await wrapper.get('[data-message-queue]').trigger('click')
    await flushPromises()
    return wrapper.get('[data-queue-dialog]')
  }

  it('shows the in-flight queue entry once and leaves both sessions untouched', async () => {
    const item = { id: 1, text: 'Upload', attachments: [{}, {}] }
    setQueue('s2', [{ id: 1, text: 'Other session' }])
    const flight = beginSend('s1', { item })
    setQueue('s1', [item, { id: 2, text: 'Later' }])
    const dialog = await open(view())
    expect(dialog.text()).toContain('Message queue (2)')
    expect(dialog.text()).not.toContain('Other session')
    const row = dialog.get('[data-queue-item]')
    expect(row.text()).toContain('Sending… · 2 attachments')
    expect(row.find('button').exists()).toBe(false)
    expect(workspaceQueues.get('s1')[0]).toBe(item)
    endSend('s1', flight)
    setQueue('s1', workspaceQueues.get('s1').slice(1))
    workspaceDrafts.set('s1', item.text)
    failSend('s1', 'Disconnected')
    await flushPromises()
    expect(dialog.text()).toContain('Disconnected')
    expect(dialog.text()).not.toContain('was delivered')
  })

  it('tracks a direct send without offering a second submission', async () => {
    const dialog = await open(view())
    const flight = beginSend('s1', { text: '', keys: ['a'] })
    await flushPromises()
    expect(dialog.text()).toContain('Sending… · 1 attachment')
    expect(dialog.get('[data-queue-item]').find('button').exists()).toBe(false)
    endSend('s1', flight, 'Upload failed')
    await flushPromises()
    expect(dialog.text()).toContain('Upload failed')
    expect(dialog.text()).not.toContain('was delivered')
  })

  it('retries the restored draft through the composer before releasing later messages', async () => {
    workspaceDrafts.set('s1', 'First')
    setQueue('s1', [{ id: 2, text: 'Second' }])
    failSend('s1', 'Connection lost')
    const dialog = await open(view())
    expect(dialog.text()).toContain('Connection lost')
    expect(dialog.text()).toContain('Waits because the message before it was not sent')
    expect(mocks.send).not.toHaveBeenCalled()
    await dialog.get('.recovery button').trigger('click')
    await flushPromises()
    expect(mocks.send.mock.calls.map(args => args[0])).toEqual(['First', 'Second'])
    expect(heldQueues.has('s1')).toBe(false)
  })

  it('confirms discard again if the draft changes and only sends the remaining queue', async () => {
    workspaceDrafts.set('s1', 'Original')
    setQueue('s1', [{ id: 2, text: 'Second' }])
    failSend('s1', 'Connection lost')
    const dialog = await open(view())
    const discard = () => dialog.findAll('.recovery button')[1].trigger('click')
    await discard()
    workspaceDrafts.set('s1', 'Edited')
    await flushPromises()
    await discard()
    expect(workspaceDrafts.get('s1')).toBe('Edited')
    expect(dialog.text()).toContain('Discard draft')
    await discard()
    await flushPromises()
    expect(workspaceDrafts.has('s1')).toBe(false)
    expect(mocks.send.mock.calls.map(args => args[0])).toEqual(['Second'])
  })

  it('counts hidden reminders, filters delivered messages and reports a concurrent delivery', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([waiting, { ...waiting, id: 'gone', deliveredAt: waiting.createdAt }])
    const wrapper = view()
    await flushPromises()
    await wrapper.get('[data-pending-dismiss]').trigger('click')
    const dialog = await open(wrapper)
    expect(dialog.findAll('[data-queue-item]')).toHaveLength(1)
    expect(dialog.text()).toContain('Message queue (1)')
    expect(dialog.get('time').text()).toContain('2025')
    mocks.api.pushSessionMessage.mockRejectedValueOnce(Object.assign(new Error('Conflict'), { status: 409 }))
    mocks.api.listSessionMessages.mockResolvedValue([])
    await dialog.get('[data-pending-send-now]').trigger('click')
    await flushPromises()
    expect(dialog.get('[role=status]').text()).toContain('delivered')
    expect(dialog.find('[data-queue-empty]').exists()).toBe(true)
  })

  it('shares row actions with the conversation and keeps errors on the affected message', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([waiting, { ...waiting, id: 'two', body: 'Follow up' }])
    const wrapper = view()
    const dialog = await open(wrapper)
    let reject
    mocks.api.pushSessionMessage.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    await dialog.get('[data-pending-interrupt]').trigger('click')
    expect(wrapper.get('[data-pending-message] [data-pending-send-now]').element.disabled).toBe(true)
    expect(mocks.api.pushSessionMessage).toHaveBeenCalledWith('s1', 'one', { interrupt: true })
    reject(new Error('Agent disconnected'))
    await flushPromises()
    const rows = dialog.findAll('[data-queue-item]')
    expect(rows[0].text()).toContain('Agent disconnected')
    expect(rows[1].text()).not.toContain('Agent disconnected')
  })

  it('uses the full hub count and loads a later page without claiming delivery', async () => {
    mocks.api.listSessionMessages.mockResolvedValue({ items: [waiting], total: 201, pageSize: 200 })
    const wrapper = view()
    const dialog = await open(wrapper)
    expect(dialog.text()).toContain('Message queue (201)')
    mocks.api.listSessionMessages.mockResolvedValue({ items: [{ ...waiting, id: 'last', body: 'Last message' }], total: 201, pageSize: 200 })
    await dialog.findAll('footer button')[1].trigger('click')
    await flushPromises()
    expect(mocks.api.listSessionMessages).toHaveBeenLastCalledWith('s1', 200)
    expect(dialog.text()).toContain('Last message')
    expect(dialog.get('[role=status]').text()).toBe('')
  })

  it('does not retype a composer message already held by the agent', async () => {
    const wrapper = view()
    await flushPromises()
    await send(wrapper, 'Once only')
    const dialog = await open(wrapper)
    expect(dialog.find('[data-pending-send-now]').exists()).toBe(false)
    await dialog.get('[data-pending-interrupt]').trigger('click')
    expect(mocks.interruptQueue).toHaveBeenCalledOnce()
    expect(mocks.send).toHaveBeenCalledOnce()
    expect(mocks.api.pushSessionMessage).not.toHaveBeenCalled()
  })
})
