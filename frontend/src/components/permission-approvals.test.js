// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import TerminalView from './TerminalView.vue'

const mocks = vi.hoisted(() => ({
  api: {
    getTranscript: vi.fn().mockResolvedValue(''),
    getConversation: vi.fn().mockResolvedValue({ source: 'scrollback', entries: [], text: '', nextOffset: 0, length: 0 }),
    listPermissions: vi.fn().mockResolvedValue([]),
    decidePermission: vi.fn(async (_session, _request, decision) => ({ decision })),
    updateSession: vi.fn().mockResolvedValue({})
  }
}))

vi.mock('../api.js', () => ({
  api: mocks.api,
  getSharedTranscript: vi.fn().mockResolvedValue(''),
  getSharedConversation: vi.fn().mockResolvedValue({ source: 'scrollback', entries: [], text: '', nextOffset: 0, length: 0 })
}))

const session = (extra = {}) => ({ id: 's1', title: 'One', phase: 'Running', mode: 'Interactive', ...extra })

function mountView({ attachTo, ...props } = {}) {
  return mount(TerminalView, {
    props: { session: session(), ...props },
    attachTo,
    global: { stubs: { TerminalPane: true, ShareSessionDialog: true } }
  })
}

describe('in-app permission approvals', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.listPermissions.mockResolvedValue([])
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())

  it('shows pending permission requests with allow/always/deny actions', async () => {
    mocks.api.listPermissions.mockResolvedValue([{ id: 'p1', tool: 'Bash', summary: 'Run a shell command.' }])
    const wrapper = mountView()
    await flushPromises()

    expect(wrapper.text()).toContain('The agent wants to use Bash.')
    expect(wrapper.text()).toContain('Run a shell command.')
    const labels = wrapper.findAll('.perm-actions button').map(b => b.text())
    expect(labels).toEqual(['Allow', 'Deny', 'Always allow', 'Allow everything'])
  })

  it.each([undefined, 'link'])('announces an approval once to a viewer (%s)', async sharedToken => {
    const viewer = session({ accessRole: 'Viewer', approvalPending: true })
    const wrapper = mountView({ session: viewer, sharedToken })
    await flushPromises()
    const line = wrapper.get('[data-watching][role=status]')
    expect(line.text()).toBe('Read-only · Waiting for the owner to approve a tool')
    expect(wrapper.find('[data-workspace-activity]').exists()).toBe(false)
    expect(wrapper.find('.perm-actions').exists()).toBe(false)
    const changes = vi.fn()
    const observer = new MutationObserver(changes)
    observer.observe(line.element, { subtree: true, characterData: true, childList: true })
    await wrapper.setProps({ session: { ...viewer } })
    await flushPromises()
    expect(changes).not.toHaveBeenCalled()
    observer.disconnect()
    await wrapper.setProps({ session: session({ accessRole: 'Viewer' }) })
    expect(line.text()).toBe('Read-only')
    expect(mocks.api.listPermissions).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('tells a viewer that somebody is waited for when the hub knows, and only "Read-only" otherwise (#800 review)', async () => {
    const wrapper = mountView({ session: session({ accessRole: 'Viewer' }) })
    await flushPromises()
    const terminal = wrapper.findComponent({ name: 'TerminalPane' })
    terminal.vm.$emit('status', 'connected')
    terminal.vm.$emit('activity', { state: 'working', source: 'hooks' })
    await flushPromises()
    expect(wrapper.get('[data-watching]').text()).toBe('Read-only')
    expect(wrapper.get('[data-workspace-activity]').classes()).not.toContain('said-below')
    await wrapper.setProps({ session: session({ accessRole: 'Viewer', questionPending: true }) })
    expect(wrapper.get('[data-watching]').text()).toBe('Read-only · Waiting for the owner or a collaborator')
    expect(wrapper.get('[data-workspace-activity]').classes()).toContain('said-below')
    // A finished turn sets the same flag; nobody is waited for then.
    terminal.vm.$emit('activity', { state: 'idle', source: 'hooks' })
    await flushPromises()
    expect(wrapper.get('[data-watching]').text()).toBe('Read-only')
    wrapper.unmount()
  })

  it('says once that an approval waits, and marks the chat while a pane may cover it (#783)', async () => {
    mocks.api.listPermissions.mockResolvedValue([{ id: 'p1', tool: 'Bash', summary: 'npm test' }])
    const wrapper = mountView()
    await flushPromises()
    // Still there for a screen reader: it is the live region.
    expect(wrapper.get('[data-workspace-activity]').classes()).toContain('said-below')
    expect(wrapper.find('[data-chat-waiting]').exists()).toBe(false)
    await wrapper.get('[data-view="terminal"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-chat-waiting]').exists()).toBe(true)
    expect(wrapper.get('[data-view="chat"]').attributes('aria-label')).toBe('Chat — the agent waits for your approval')
    wrapper.unmount()
  })

  it('turns on auto approve from the prompt and clears the pending requests', async () => {
    mocks.api.listPermissions.mockResolvedValueOnce([{ id: 'p1', tool: 'Bash', summary: null }])
    const wrapper = mountView()
    await flushPromises()

    // The backend resolves the pending requests when auto approve is switched on.
    mocks.api.listPermissions.mockResolvedValue([])
    await wrapper.find('[data-auto-approve]').trigger('click')
    await flushPromises()
    // It asks first, like the composer's toggle (#579).
    expect(mocks.api.updateSession).not.toHaveBeenCalled()
    await wrapper.get('[data-approvals] [data-auto-approve-confirm-on]').trigger('click')
    await flushPromises()

    expect(mocks.api.updateSession).toHaveBeenCalledWith('s1', { autoApprove: true })
    // No banner (#579): the composer's badge shows the state, in the warning colour.
    const state = wrapper.get('[data-workspace-composer] [data-auto-approve-state]')
    expect(state.attributes('data-on')).toBe('true')
    expect(state.get('.text').text()).toBe('Auto-approve on')
    expect(wrapper.find('.perm').exists()).toBe(false)
    expect(wrapper.get('[data-decided-approval]').text()).toContain('Auto approve turned on · 1 open request allowed')
  })

  it('resolves a request and removes it from the list', async () => {
    mocks.api.listPermissions.mockResolvedValue([{ id: 'p1', tool: 'Bash', summary: null }])
    const wrapper = mountView()
    await flushPromises()

    await wrapper.findAll('.perm-actions button').find(b => b.text() === 'Always allow').trigger('click')
    await flushPromises()

    expect(mocks.api.decidePermission).toHaveBeenCalledWith('s1', 'p1', 'allowAlways')
    expect(wrapper.find('.perm').exists()).toBe(false)
  })

  it('polls while the session is live', async () => {
    mountView()
    await flushPromises()
    expect(mocks.api.listPermissions).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(4000)
    expect(mocks.api.listPermissions).toHaveBeenCalledTimes(2)
  })

  it('does not poll for viewers, shared links or finished sessions', async () => {
    const viewer = mountView({ session: session({ accessRole: 'Viewer' }) })
    await flushPromises()
    expect(mocks.api.listPermissions).not.toHaveBeenCalled()
    viewer.unmount()

    const shared = mountView({ sharedToken: 'tok' })
    await flushPromises()
    expect(mocks.api.listPermissions).not.toHaveBeenCalled()
    shared.unmount()

    const done = mountView({ session: session({ phase: 'Succeeded' }) })
    await flushPromises()
    expect(mocks.api.listPermissions).not.toHaveBeenCalled()
    done.unmount()
  })

})

// #579: the approvals, the auto approve state and the model leave the space above the conversation.
describe('compact approvals and auto approve (#579)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.listPermissions.mockResolvedValue([])
    mocks.api.sessionModels = vi.fn().mockResolvedValue({ freshness: 'fresh', fetchedAt: new Date().toISOString(), selected: 'model-a', selectedListed: true,
      switchMode: 'live', canSwitch: true, catalog: { state: 'ok', verified: true, source: 'cli', models: [{ id: 'model-a', isDefault: true }, { id: 'model-b' }] } })
    mocks.api.switchSessionModel = vi.fn().mockResolvedValue({ mode: 'live', model: 'model-b', confirmation: 'Set model to model-b' })
  })
  afterEach(() => { delete mocks.api.sessionModels; delete mocks.api.switchSessionModel })

  it('puts a pending approval in one row next to the composer, below the conversation', async () => {
    mocks.api.listPermissions.mockResolvedValue([{ id: 'p1', tool: 'Bash', summary: 'npm test -- --watch=false' }])
    const wrapper = mountView()
    await flushPromises()
    const stack = wrapper.get('.terminal-stack').element
    const tray = wrapper.get('[data-approvals]').element
    const conversation = wrapper.get('[data-workspace-conversation]').element
    const composer = wrapper.get('[data-workspace-composer]').element
    expect(stack.contains(tray)).toBe(true)
    expect(conversation.compareDocumentPosition(tray) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(tray.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Nothing of it is left above the conversation.
    expect(wrapper.findAll('.term-wrap > .perm')).toHaveLength(0)
    const details = wrapper.get('[data-approval-details]')
    expect(details.attributes('aria-expanded')).toBe('false')
    await details.trigger('click')
    expect(wrapper.get('[data-approval]').attributes('data-expanded')).toBe('true')
    expect(details.attributes('aria-expanded')).toBe('true')
  })

  it('leaves a decided approval as one line in the conversation', async () => {
    mocks.api.listPermissions.mockResolvedValueOnce([{ id: 'p1', tool: 'Bash', summary: 'npm test' }])
    const wrapper = mountView()
    await flushPromises()
    await wrapper.findAll('.perm-actions button').find(b => b.text() === 'Deny').trigger('click')
    await flushPromises()
    expect(mocks.api.decidePermission).toHaveBeenCalledWith('s1', 'p1', 'deny')
    expect(wrapper.find('[data-approvals]').exists()).toBe(false)
    const line = wrapper.get('[data-workspace-conversation] [data-decided-approval]')
    expect(line.attributes('data-decision')).toBe('deny')
    expect(line.text()).toContain('Denied · The agent wants to use Bash. — npm test')
  })

  it('shows the decision the hub stored, not the button that was pressed', async () => {
    mocks.api.listPermissions.mockResolvedValueOnce([{ id: 'p1', tool: 'mcp__docs__search', summary: null }])
    mocks.api.decidePermission.mockResolvedValueOnce({ decision: 'deny' })
    const wrapper = mountView()
    await flushPromises()
    await wrapper.findAll('.perm-actions button').find(b => b.text() === 'Allow').trigger('click')
    await flushPromises()
    const line = wrapper.get('[data-decided-approval]')
    expect(line.attributes('data-decision')).toBe('deny')
    expect(line.text()).toContain('Denied · ')
  })

  it('asks before turning auto approve on, with the root warning, and turns it off at once', async () => {
    const wrapper = mountView({ session: session({ runAsRoot: true }) })
    await flushPromises()
    const toggle = wrapper.get('[data-workspace-composer] [data-auto-approve-toggle]')
    expect(toggle.attributes('aria-pressed')).toBe('false')
    await toggle.trigger('click')
    expect(mocks.api.updateSession).not.toHaveBeenCalled()
    expect(wrapper.get('[data-auto-approve-confirm]').text()).toContain('runs as root')
    await wrapper.get('[data-auto-approve-confirm-on]').trigger('click')
    await flushPromises()
    expect(mocks.api.updateSession).toHaveBeenCalledWith('s1', { autoApprove: true })
    expect(toggle.attributes('aria-pressed')).toBe('true')
    expect(toggle.attributes('title')).toContain('runs as root')
    await toggle.trigger('click')
    await flushPromises()
    expect(mocks.api.updateSession).toHaveBeenLastCalledWith('s1', { autoApprove: false })
    expect(toggle.attributes('aria-pressed')).toBe('false')
  })

  it('cancels the confirmation with Escape', async () => {
    const wrapper = mountView({ attachTo: document.body })
    await flushPromises()
    await wrapper.get('[data-auto-approve-toggle]').trigger('click')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(wrapper.find('[data-auto-approve-confirm]').exists()).toBe(false)
    expect(mocks.api.updateSession).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('asks first when "Allow everything" is pressed on a root session, and does nothing on cancel', async () => {
    mocks.api.listPermissions.mockResolvedValue([{ id: 'p1', tool: 'Bash', summary: 'rm -rf build' }])
    const wrapper = mountView({ session: session({ runAsRoot: true }) })
    await flushPromises()
    await wrapper.get('[data-auto-approve]').trigger('click')
    const confirm = wrapper.get('[data-approvals] [data-auto-approve-confirm]')
    expect(confirm.text()).toContain('Auto approve every tool for the rest of this session?')
    expect(confirm.text()).toContain('runs as root')
    expect(mocks.api.updateSession).not.toHaveBeenCalled()
    await confirm.get('[data-auto-approve-confirm-cancel]').trigger('click')
    expect(wrapper.find('[data-approvals] [data-auto-approve-confirm]').exists()).toBe(false)
    expect(mocks.api.updateSession).not.toHaveBeenCalled()
    expect(mocks.api.decidePermission).not.toHaveBeenCalled()
    await wrapper.get('[data-auto-approve]').trigger('click')
    await wrapper.get('[data-approvals] [data-auto-approve-confirm-on]').trigger('click')
    await flushPromises()
    expect(mocks.api.updateSession).toHaveBeenCalledWith('s1', { autoApprove: true })
  })

  it('keeps auto approve in sight beside the terminal and, where that covers the composer, in its key row', async () => {
    const wrapper = mountView({ initialUi: 'terminal', session: session({ autoApprove: true }) })
    await flushPromises()
    for (const place of ['[data-workspace-composer]', '[data-terminal-keys]'])
      expect(wrapper.get(`${place} [data-auto-approve-state]`).attributes('data-on'), place).toBe('true')
    expect(wrapper.find('[data-session-bar] [data-model-switch]').exists()).toBe(false)
  })

  it('shows a collaborator the state while it is on, without the toggle, and a shared link nothing', async () => {
    const collaborator = mountView({ session: session({ accessRole: 'Collaborator', autoApprove: true }) })
    await flushPromises()
    expect(collaborator.find('[data-auto-approve-toggle]').exists()).toBe(false)
    expect(collaborator.get('[data-auto-approve-badge]').text()).toContain('Auto-approve on')
    collaborator.unmount()
    const shared = mountView({ sharedToken: 'tok', session: session({ accessRole: 'Viewer', autoApprove: true }) })
    await flushPromises()
    expect(shared.find('[data-auto-approve-state]').exists()).toBe(false)
    expect(shared.find('[data-model-switch]').exists()).toBe(false)
    shared.unmount()
  })

  it('switches the model from the composer, the picker opening upwards', async () => {
    const wrapper = mountView()
    await flushPromises()
    const composer = wrapper.get('[data-workspace-composer]')
    await composer.get('[data-model-switch-toggle]').trigger('click')
    await flushPromises()
    expect(composer.get('[data-model-switch-pop]').classes()).toContain('up')
    await composer.get('[data-model-switch-option="model-b"]').trigger('click')
    await composer.get('[data-model-switch-apply]').trigger('click')
    await flushPromises()
    expect(mocks.api.switchSessionModel).toHaveBeenCalledWith('s1', 'model-b')
    expect(composer.get('[data-model-current]').text()).toBe('model-b')
  })

  it('refuses the switch while an approval is open, and says why', async () => {
    mocks.api.listPermissions.mockResolvedValue([{ id: 'p1', tool: 'Bash', summary: null }])
    const wrapper = mountView()
    await flushPromises()
    await wrapper.get('[data-model-switch-toggle]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-model-switch-option="model-b"]').trigger('click')
    expect(wrapper.get('[data-model-switch-apply]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-model-switch-busy]').text()).toContain('An approval is waiting')
  })
})
