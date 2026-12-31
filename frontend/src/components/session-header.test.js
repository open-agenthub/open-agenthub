// @vitest-environment happy-dom
// The session bar keeps a fixed set of primary controls in one row; the rest lives in the "⋯"
// session menu (#551). These pin which control is where, per role.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import TerminalView from './TerminalView.vue'
import SessionMenu from './workspace/SessionMenu.vue'

const mocks = vi.hoisted(() => ({
  api: {
    getTranscript: vi.fn().mockResolvedValue(''),
    getConversation: vi.fn().mockResolvedValue({ source: 'scrollback', entries: [], text: '', nextOffset: 0, length: 0 }),
    listPermissions: vi.fn().mockResolvedValue([]),
    listSessionMessages: vi.fn().mockResolvedValue([]),
    listProviderAccounts: vi.fn().mockResolvedValue({}),
    providerSwitchStatus: vi.fn().mockResolvedValue({ available: false, reason: 'Not now.' }),
    sessionModels: vi.fn().mockResolvedValue({ selected: 'model-a', switchMode: 'live', canSwitch: true, models: [] })
  }
}))

vi.mock('../api.js', () => ({
  api: mocks.api,
  config: {},
  getSharedTranscript: vi.fn().mockResolvedValue(''),
  getSharedConversation: vi.fn().mockResolvedValue({ source: 'scrollback', entries: [], text: '', nextOffset: 0, length: 0 })
}))

const longEmail = 'firstname.lastname-with-a-long-alias@engineering.your-org.example'
const session = (extra = {}) => ({ id: 's1', title: 'Coder', phase: 'Running', mode: 'Interactive', agent: 'Claude',
  authMode: 'Subscription', credentialId: 'work0001', accessRole: 'Owner', ...extra })

function mountTerminal(props = {}) {
  return mount(TerminalView, {
    props: { session: session(), ...props },
    attachTo: document.body,
    global: { stubs: { TerminalPane: true, ShareSessionDialog: true, ContinueLocallyDialog: true } }
  })
}
// Lays the bar out at a width (jsdom lays nothing out) and lets it measure itself again (#712).
async function barWidth(wrapper, width, scrollWidth = width) {
  const bar = wrapper.get('[data-session-bar]').element
  Object.defineProperty(bar, 'clientWidth', { configurable: true, value: width })
  Object.defineProperty(bar, 'scrollWidth', { configurable: true, value: scrollWidth })
  window.dispatchEvent(new Event('resize'))
  await flushPromises()
}
// The bar's own row, without what the menu holds.
const barOnly = wrapper => {
  const bar = wrapper.get('[data-session-bar]').element.cloneNode(true)
  bar.querySelector('[data-session-menu-panel]')?.remove()
  return bar
}

describe('session bar (#551)', () => {
  let wrapper
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.listProviderAccounts.mockResolvedValue({ Claude: [
      { id: 'work0001', label: 'Work', email: longEmail, isDefault: true },
      { id: 'home0002', label: 'Home', email: 'me@example.com' }
    ] })
  })
  afterEach(() => wrapper?.unmount())

  it('counts current reports once and clears them on recovery', async () => {
    wrapper = mountTerminal()
    const terminal = wrapper.getComponent({ name: 'TerminalPane' })
    terminal.vm.$emit('persistence', { withheld: true })
    terminal.vm.$emit('persistence', { withheld: true })
    terminal.vm.$emit('handover', { failed: true })
    await flushPromises()
    expect(wrapper.get('[data-session-problems] button').attributes('aria-label')).toBe('2 session problems')
    expect(wrapper.get('.terminal-stack').text()).not.toContain('State not saved')
    terminal.vm.$emit('handover', { failed: false })
    terminal.vm.$emit('persistence', { withheld: false })
    await flushPromises()
    expect(wrapper.find('[data-session-problems]').exists()).toBe(false)
  })

  it.each(['Viewer', 'Collaborator'])('keeps management warnings and actions from a %s', async accessRole => {
    wrapper = mountTerminal({ session: session({ accessRole, providerSwitchPending: true }) })
    wrapper.getComponent({ name: 'TerminalPane' }).vm.$emit('persistence', { withheld: true })
    await flushPromises()
    const problems = wrapper.get('[data-session-problems]')
    expect(problems.text()).toContain('Provider replacement pending')
    expect(problems.text()).not.toContain('View replacement')
    expect(problems.find('[data-state-withheld]').exists()).toBe(false)
  })

  it('keeps only the primary controls in the bar for an owner', async () => {
    wrapper = mountTerminal()
    await flushPromises()
    const bar = barOnly(wrapper)
    // The model moved to the composer (#579).
    expect(bar.querySelector('[data-model-switch]')).toBeNull()
    expect(wrapper.get('[data-workspace-composer]').find('[data-model-switch-toggle]').exists()).toBe(true)
    expect(bar.querySelector('[data-view="chat"]')).not.toBeNull()
    expect(bar.querySelector('[data-share-toggle]')).not.toBeNull()
    expect([...bar.querySelectorAll('button')].some(b => b.getAttribute('aria-label') === 'Pause')).toBe(true)
    for (const hook of ['data-account-select', 'data-open-changes', 'data-send-message-toggle', 'data-edit-session',
      'data-continue-locally-toggle', 'data-provider-switch-open'])
      expect(bar.querySelector(`[${hook}]`), hook).toBeNull()
    // The long e-mail is nowhere in the bar's row; the menu shows it in full.
    expect(bar.textContent).not.toContain(longEmail)
    const panel = wrapper.get('[data-session-menu-panel]')
    expect(panel.get('[data-account-identity]').text()).toBe(longEmail)
    for (const hook of ['data-account-select', 'data-open-changes', 'data-send-message-toggle', 'data-edit-session',
      'data-continue-locally-toggle', 'data-provider-switch-open'])
      expect(panel.find(`[${hook}]`).exists(), hook).toBe(true)
  })

  it('names accounts in the menu as the person named them, with the full e-mail underneath', async () => {
    mocks.api.listProviderAccounts.mockResolvedValue({ Claude: [
      { id: 'work0001', label: 'Client project', email: longEmail, isDefault: true },
      { id: 'home0002', label: '', email: 'me@example.com' }
    ] })
    wrapper = mountTerminal()
    await flushPromises()
    expect(wrapper.findAll('[data-account-option]').map(o => o.text())).toEqual(['Client project', 'me'])
    expect(wrapper.get('[data-account-option="work0001"]').attributes('title')).toBe(`Client project — ${longEmail}`)
    expect(wrapper.get('[data-account-identity]').text()).toBe(longEmail)
  })

  it('polls the provider switch only while its panel is open, though it stays mounted in the menu', async () => {
    vi.useFakeTimers()
    try {
      wrapper = mountTerminal()
      await flushPromises()
      // One read on mount tells whether a replacement is already running.
      expect(mocks.api.providerSwitchStatus).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(20000)
      expect(mocks.api.providerSwitchStatus).toHaveBeenCalledTimes(1)
      await wrapper.get('[data-session-menu-toggle]').trigger('click')
      await wrapper.get('[data-provider-switch-open]').trigger('click')
      await flushPromises()
      const opened = mocks.api.providerSwitchStatus.mock.calls.length
      await vi.advanceTimersByTimeAsync(4100)
      expect(mocks.api.providerSwitchStatus.mock.calls.length).toBeGreaterThanOrEqual(opened + 2)
      // Closed again: no more reads.
      await wrapper.get('[data-session-menu-toggle]').trigger('click')
      await wrapper.get('[data-provider-switch-open]').trigger('click')
      await flushPromises()
      const closed = mocks.api.providerSwitchStatus.mock.calls.length
      await vi.advanceTimersByTimeAsync(20000)
      expect(mocks.api.providerSwitchStatus).toHaveBeenCalledTimes(closed)
    } finally { vi.useRealTimers() }
  })

  it('shows a problem while a provider replacement is pending', async () => {
    mocks.api.providerSwitchStatus.mockResolvedValue({ available: false,
      operation: { request: { target: { agent: 'Codex' } }, progress: { phase: 'requested' } } })
    wrapper = mountTerminal()
    await flushPromises()
    expect(wrapper.get('[data-session-problems] button').attributes('aria-label')).toBe('1 session problem')
    expect(wrapper.get('[data-provider-switch-open]').text()).toBe('Provider replacement…')
    mocks.api.providerSwitchStatus.mockResolvedValue({ available: false, reason: 'Not now.' })
  })

  it('shows a problem when the session record says a replacement is held', async () => {
    wrapper = mountTerminal({ session: session({ providerSwitchPending: true }) })
    await flushPromises()
    expect(wrapper.find('[data-session-problems]').exists()).toBe(true)
  })

  it('keeps the viewer’s model and message queue read-only', async () => {
    // Twice: the bar's chip, then the one in ⋯ once the bar is phone-sized.
    mocks.api.sessionModels.mockResolvedValueOnce({ selected: 'model-a', switchMode: 'live', canSwitch: false, models: [] })
      .mockResolvedValueOnce({ selected: 'model-a', switchMode: 'live', canSwitch: false, models: [] })
    wrapper = mountTerminal({ session: session({ accessRole: 'Viewer' }) })
    await flushPromises()
    const bar = barOnly(wrapper)
    expect(bar.querySelector('[data-share-toggle]')).toBeNull()
    // No composer for a viewer: the model is read-only in the session bar, and in ⋯ on a phone (#712).
    expect(wrapper.find('[data-workspace-composer]').exists()).toBe(false)
    expect(bar.querySelector('[data-model-readonly]')).not.toBeNull()
    expect(wrapper.find('[data-menu-session-controls]').exists()).toBe(false)
    expect(wrapper.find('.conversation-toolbar').exists()).toBe(false)
    expect(wrapper.find('[data-model-switch-toggle]').exists()).toBe(false)
    expect(wrapper.find('[data-auto-approve-toggle]').exists()).toBe(false)
    expect(bar.textContent).toContain('Read-only')
    expect(wrapper.get('[data-session-menu-panel]').findAll('button').map(b => b.text())).toEqual(['Message queue 0', 'Changes'])
    // A phone: find, the model and the billing type move into ⋯; one model chip, not two.
    await barWidth(wrapper, 390)
    expect(barOnly(wrapper).querySelector('[data-model-readonly], [data-find-toggle]')).toBeNull()
    const controls = wrapper.get('[data-menu-session-controls]')
    expect(controls.find('[data-model-readonly]').exists()).toBe(true)
    expect(controls.get('[data-menu-account]').text()).toBe('Subscription')
    expect(wrapper.findAll('[data-model-switch]')).toHaveLength(1)
    expect(wrapper.get('[data-session-menu-panel]').findAll('button').map(b => b.text())).toEqual(['Message queue 0', 'Find in conversation', 'Changes'])
    await wrapper.get('[data-session-menu-toggle]').trigger('click')
    await wrapper.get('[data-message-queue]').trigger('click')
    await flushPromises()
    expect(mocks.api.listSessionMessages).not.toHaveBeenCalled()
    const dialog = wrapper.get('[data-queue-dialog]')
    expect(dialog.findAll('button').map(b => b.attributes('aria-label'))).toEqual(['Close message queue'])
  })

  it('moves find and the composer-less controls into ⋯ when the wide bar would overflow, and back with room (#712)', async () => {
    wrapper = mountTerminal({ session: session({ phase: 'Stopped' }) })
    await flushPromises()
    await barWidth(wrapper, 600, 760)
    expect(wrapper.find('[data-session-bar]').attributes('data-bar-compact')).toBe('')
    expect(barOnly(wrapper).querySelector('[data-find-toggle], [data-model-switch]')).toBeNull()
    // The owner's account stays named on a phone-sized bar, without a selector (stopped session).
    expect(wrapper.find('[data-account-switch]').exists()).toBe(false)
    expect(wrapper.get('[data-menu-account]').text()).toContain('Work')
    // Not back at a width that still overflowed, back once the measured room exists.
    await barWidth(wrapper, 700, 700)
    expect(wrapper.find('[data-session-bar]').attributes('data-bar-compact')).toBe('')
    await barWidth(wrapper, 800, 800)
    expect(wrapper.find('[data-session-bar]').attributes('data-bar-compact')).toBeUndefined()
    expect(barOnly(wrapper).querySelector('[data-find-toggle]')).not.toBeNull()
  })

  it('switches one pane at a time from the bar, with the chat always there (#783)', async () => {
    wrapper = mountTerminal({ session: session({ repos: [{ url: 'https://example.com/acme/billing.git' }], browser: { phase: 'Running' } }) })
    await flushPromises()
    const buttons = () => wrapper.findAll('nav.tabs button')
    expect(buttons().map(b => b.text())).toEqual(['Chat', 'Browser', 'Files', 'Changes', 'Terminal'])
    const agent = wrapper.get('terminal-pane-stub[kind="agent"]').element
    for (const name of ['files', 'terminal', 'chat']) {
      await wrapper.get(`nav.tabs [data-view="${name}"]`).trigger('click')
      await flushPromises()
      expect(buttons().filter(b => b.attributes('aria-pressed') === 'true').map(b => b.attributes('data-view'))).toEqual([name])
      expect(wrapper.find('[data-workspace-composer]').exists()).toBe(true)
      expect(wrapper.get('terminal-pane-stub[kind="agent"]').element).toBe(agent)
    }
  })

  it('closes the open pane with its own button, every pane alike (#826)', async () => {
    wrapper = mountTerminal({ session: session({ repos: [{ url: 'https://example.com/acme/billing.git' }], browser: { phase: 'Running' } }) })
    await flushPromises()
    const open = () => wrapper.get('nav.tabs button[aria-pressed="true"]').attributes('data-view')
    // A running browser is open already.
    await wrapper.get('nav.tabs [data-view="chat"]').trigger('click')
    for (const name of ['browser', 'files', 'changes', 'terminal']) {
      const button = wrapper.get(`nav.tabs [data-view="${name}"]`)
      await button.trigger('click'); await flushPromises()
      expect(open()).toBe(name)
      await button.trigger('click'); await flushPromises()
      expect(open()).toBe('chat')
    }
    await wrapper.get('nav.tabs [data-view="chat"]').trigger('click'); await flushPromises()
    expect(open()).toBe('chat')
  })

  it('opens the shell on demand in the terminal pane and keeps it', async () => {
    wrapper = mountTerminal()
    await flushPromises()
    await wrapper.get('[data-view="terminal"]').trigger('click')
    expect(wrapper.find('terminal-pane-stub[kind="shell"]').exists()).toBe(false)
    await wrapper.get('[data-terminal-tab="shell"]').trigger('click')
    const shell = wrapper.get('terminal-pane-stub[kind="shell"]').element
    await wrapper.get('[data-terminal-tab="agent"]').trigger('click')
    await wrapper.get('[data-view="chat"]').trigger('click')
    expect(wrapper.get('terminal-pane-stub[kind="shell"]').element).toBe(shell)
    expect(wrapper.find('[data-terminal-read-along]').exists()).toBe(false)
  })

  it('shows a viewer the agent terminal to read along, without a shell', async () => {
    wrapper = mountTerminal({ session: session({ accessRole: 'Viewer' }) })
    await flushPromises()
    await wrapper.get('[data-view="terminal"]').trigger('click')
    expect(wrapper.get('[data-terminal-read-along]').text()).toBe('Read along')
    expect(wrapper.find('[data-terminal-tab="shell"]').exists()).toBe(false)
    expect(wrapper.find('[data-terminal-attach]').exists()).toBe(false)
  })

  it('gives a streaming session a terminal pane with the shell only', async () => {
    wrapper = mountTerminal({ session: session({ uiMode: 'chat' }) })
    await flushPromises()
    await wrapper.get('[data-view="terminal"]').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('[data-terminal-tab]').map(b => b.text())).toEqual(['Your shell'])
    expect(wrapper.findAll('terminal-pane-stub').map(p => p.attributes('kind'))).toEqual(['shell'])
  })

  it('returns the focus to the bar when Escape closes a pane from inside', async () => {
    wrapper = mountTerminal()
    await flushPromises()
    await wrapper.get('[data-view="terminal"]').trigger('click')
    const tab = wrapper.get('[data-terminal-tab="agent"]')
    tab.element.focus()
    await tab.trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.get('[data-view="chat"]').attributes('aria-pressed')).toBe('true')
    // Back to the button of the pane, where the keyboard came from.
    expect(document.activeElement).toBe(wrapper.get('[data-view="terminal"]').element)
  })

  it('takes the keyboard into a pane opened with it, not the mouse (#800 review)', async () => {
    wrapper = mountTerminal()
    await flushPromises()
    const files = wrapper.get('[data-view="files"]')
    files.element.focus()
    await files.trigger('click', { detail: 1 })
    await flushPromises()
    expect(document.activeElement).toBe(files.element)
    await wrapper.get('[data-view="chat"]').trigger('click', { detail: 1 })
    await files.trigger('click', { detail: 0 })
    await flushPromises()
    const pane = wrapper.get('[data-session-pane]')
    expect(document.activeElement).toBe(pane.element)
    expect(pane.attributes('aria-label')).toBe('Files')
    await pane.trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(document.activeElement).toBe(files.element)
  })

  it.each([['terminal', 'terminal', 'agent'], ['chat', 'chat', null]])('leaves no empty pane when a %s session ends with the shell open (#800 review)', async (uiMode, view, tab) => {
    wrapper = mountTerminal({ session: session({ uiMode }) })
    await flushPromises()
    await wrapper.get('[data-view="terminal"]').trigger('click')
    if (uiMode === 'terminal') await wrapper.get('[data-terminal-tab="shell"]').trigger('click')
    await wrapper.setProps({ session: session({ uiMode, phase: 'Succeeded' }) })
    await flushPromises()
    expect(wrapper.get(`[data-view="${view}"]`).attributes('aria-pressed')).toBe('true')
    if (tab) expect(wrapper.get(`[data-terminal-tab="${tab}"]`).attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('terminal-pane-stub[kind="shell"]').exists()).toBe(false)
  })

  it('opens find from the bar and has no toolbar above the conversation (#712)', async () => {
    wrapper = mountTerminal({ session: session({ accessRole: 'Viewer' }) })
    await flushPromises()
    expect(wrapper.find('.conversation-toolbar').exists()).toBe(false)
    const toggle = wrapper.get('[data-session-bar] [data-find-toggle]')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(toggle.attributes('aria-keyshortcuts')).toMatch(/^(Control|Meta)\+F$/)
    await toggle.trigger('click')
    await flushPromises()
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(wrapper.get('[data-find-input]').element)
    await toggle.trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-conversation-find]').exists()).toBe(false)
    // On a phone the same row opens from ⋯, and Escape then returns focus to ⋯.
    await barWidth(wrapper, 390)
    await wrapper.get('[data-session-menu-toggle]').trigger('click')
    await wrapper.get('[data-find-menu]').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-find-input]').element)
    await wrapper.get('[data-find-input]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-session-menu-toggle]').element)
  })

  it('gives a shared-link reader no account, model switch or management', async () => {
    wrapper = mountTerminal({ sharedToken: 'tok', session: session({ accessRole: 'Viewer' }) })
    await flushPromises()
    expect(wrapper.find('[data-model-switch]').exists()).toBe(false)
    expect(wrapper.find('[data-share-toggle]').exists()).toBe(false)
    expect(wrapper.get('[data-session-menu-panel]').findAll('button').map(b => b.text())).toEqual(['Message queue 0', 'Changes'])
    await wrapper.get('[data-session-menu-toggle]').trigger('click')
    await wrapper.get('[data-message-queue]').trigger('click')
    await flushPromises()
    expect(mocks.api.listSessionMessages).not.toHaveBeenCalled()
    const dialog = wrapper.get('[data-queue-dialog]')
    expect(dialog.findAll('button').map(b => b.attributes('aria-label'))).toEqual(['Close message queue'])
  })

  it('shows the connection as a dot whose words are its accessible name', async () => {
    wrapper = mountTerminal()
    await flushPromises()
    const dot = wrapper.get('[data-connection-status]')
    expect(dot.attributes('aria-label')).toBe('Agent: connecting…')
    expect(dot.classes()).toContain('pending')
    wrapper.findComponent({ name: 'TerminalPane' }).vm.$emit('status', 'connected')
    await flushPromises()
    expect(dot.attributes('aria-label')).toBe('Agent: connected')
    expect(dot.attributes('title')).toBe('Agent: connected')
    expect(dot.classes()).toContain('ok')
    expect(dot.text()).toBe('')
  })

  it('shows a problem when messages are open', async () => {
    mocks.api.listSessionMessages.mockResolvedValue([{ id: 'm1', body: 'hi', createdAt: '2026-11-08T10:00:00Z', deliveredAt: null }])
    wrapper = mountTerminal()
    await flushPromises()
    const toggle = wrapper.get('[data-session-menu-toggle]')
    expect(toggle.attributes('aria-label')).toBe('Session actions — 1 open message')
    expect(wrapper.find('[data-session-menu-attention]').exists()).toBe(true)
  })

  it('opens the provider panel from the menu and closes the menu', async () => {
    wrapper = mountTerminal()
    await flushPromises()
    await wrapper.get('[data-session-menu-toggle]').trigger('click')
    expect(wrapper.get('[data-session-menu-panel]').isVisible()).toBe(true)
    await wrapper.get('[data-provider-switch-open]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-provider-panel]').exists()).toBe(true)
    expect(wrapper.get('[data-session-menu-toggle]').attributes('aria-expanded')).toBe('false')
  })
})

describe('SessionMenu keyboard', () => {
  let wrapper
  afterEach(() => wrapper?.unmount())
  const mountMenu = () => mount(SessionMenu, {
    attachTo: document.body,
    slots: { default: '<button class="a">A</button><select class="s"><option>x</option></select><button class="b" data-menu-closes>B</button>' }
  })

  it('opens on the button, focuses the first item and moves with the arrow keys', async () => {
    wrapper = mountMenu()
    const toggle = wrapper.get('[data-session-menu-toggle]')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(toggle.attributes('aria-controls')).toBe(wrapper.get('[data-session-menu-panel]').attributes('id'))
    await toggle.trigger('click')
    await flushPromises()
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(wrapper.get('.a').element)
    await wrapper.get('.a').trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(wrapper.get('.s').element)
    // Inside the select the arrow keys change its value; the menu leaves them alone.
    await wrapper.get('.s').trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(wrapper.get('.s').element)
    await wrapper.get('.a').element.focus()
    await wrapper.get('.a').trigger('keydown', { key: 'ArrowUp' })
    expect(document.activeElement).toBe(wrapper.get('.b').element)
  })

  it('closes on Escape and returns focus to its button', async () => {
    wrapper = mountMenu()
    const toggle = wrapper.get('[data-session-menu-toggle]')
    await toggle.trigger('click')
    await flushPromises()
    await wrapper.get('.a').trigger('keydown', { key: 'Escape' })
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(toggle.element)
  })

  it('closes after an item marked to close it and on a click outside', async () => {
    wrapper = mountMenu()
    const toggle = wrapper.get('[data-session-menu-toggle]')
    await toggle.trigger('click')
    await wrapper.get('.b').trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    await toggle.trigger('click')
    await wrapper.get('.a').trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await flushPromises()
    expect(toggle.attributes('aria-expanded')).toBe('false')
  })
})

describe('session bar at the bottom (#648) and the terminal without a composer (#649)', () => {
  let wrapper
  const attachFiles = vi.fn().mockResolvedValue()
  const sendKeys = vi.fn().mockResolvedValue()
  const TerminalPaneStub = { props: ['kind'], setup(_, { expose }) { expose({ attachFiles, sendKeys }); return () => null } }
  const mountView = (props = {}) => mount(TerminalView, {
    props: { session: session(), ...props },
    attachTo: document.body,
    global: { stubs: { TerminalPane: TerminalPaneStub, ShareSessionDialog: true, ContinueLocallyDialog: true } }
  })
  beforeEach(() => { vi.clearAllMocks(); mocks.api.listProviderAccounts.mockResolvedValue({}) })
  afterEach(() => wrapper?.unmount())

  it('puts the bar last, under the conversation and the composer, with its menu opening upwards', async () => {
    wrapper = mountView()
    await flushPromises()
    const root = wrapper.get('.term-wrap').element
    expect(root.lastElementChild.matches('[data-session-bar]')).toBe(true)
    expect(wrapper.find('[data-session-bar] [data-workspace-composer]').exists()).toBe(false)
    expect(wrapper.get('[data-session-menu-panel]').classes()).toContain('up')
  })

  it('names the session and its state in the bar (#783)', async () => {
    wrapper = mountView()
    await flushPromises()
    expect(wrapper.get('[data-bar-title] .title').text()).toBe('Coder')
    expect(wrapper.get('[data-bar-title] [data-session-mark]').exists()).toBe(true)
    expect(wrapper.get('[data-bar-status]').text()).toBe('Running')
  })

  it('names the session at the top of a phone and opens the navigation there, except behind a share link', async () => {
    wrapper = mountView({ navigationOpen: true })
    await flushPromises()
    const toggle = wrapper.get('[data-phone-head] [data-navigation-toggle]')
    expect(toggle.text()).toContain('Coder')
    expect(wrapper.find('[data-session-bar] [data-navigation-toggle]').exists()).toBe(false)
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(toggle.attributes('aria-controls')).toBe('app-sidebar')
    await toggle.trigger('click')
    expect(wrapper.emitted('navigation')).toHaveLength(1)
    wrapper.unmount()
    wrapper = mountView({ sharedToken: 'tok', session: session({ accessRole: 'Viewer', sharedBy: 'alice' }) })
    await flushPromises()
    expect(wrapper.find('[data-navigation-toggle]').exists()).toBe(false)
    expect(wrapper.get('[data-bar-title]').classes()).toContain('link')
    expect(wrapper.get('[data-phone-head] .title').text()).toBe('Coder')
    expect(wrapper.get('[data-shared-info]').text()).toBe('Shared session · Viewer · shared by alice')
  })

  it('keeps what the header said about the session in the menu', async () => {
    wrapper = mountView({ session: session({ repos: [{ url: 'https://example.com/acme/billing.git' }], schedule: '0 6 * * *',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(), sharedBy: 'bob', accessRole: 'Collaborator' }) })
    await flushPromises()
    const info = wrapper.get('[data-session-menu-panel] [data-session-info]').text()
    for (const part of ['Coder', 'Interactive', 'Claude / Subscription', 'billing', '0 6 * * *', 'Deletes in', 'shared by bob'])
      expect(info, part).toContain(part)
  })

  it('names a waiting schedule once in the menu, and that it is a routine (#728)', async () => {
    wrapper = mountView({ session: session({ mode: 'Scheduled', phase: 'Scheduled', schedule: '0 6 * * *', prompt: 'Summarise' }) })
    await flushPromises()
    const info = wrapper.get('[data-session-menu-panel] [data-session-info]').text()
    expect(info.match(/Scheduled/g)).toHaveLength(1)
    expect(wrapper.get('[data-menu-mode]').text()).toBe('· Routine')
  })

  it('offers Pause and Share in the menu for the narrow bar, to managers only', async () => {
    wrapper = mountView()
    await flushPromises()
    const panel = wrapper.get('[data-session-menu-panel]')
    expect(panel.find('[data-menu-share]').exists()).toBe(true)
    expect(panel.find('[data-menu-pause]').exists()).toBe(true)
    await panel.get('[data-menu-share]').trigger('click')
    expect(wrapper.get('[data-share-toggle]').attributes('aria-expanded')).toBe('true')
    wrapper.unmount()
    wrapper = mountView({ session: session({ accessRole: 'Viewer' }) })
    await flushPromises()
    expect(wrapper.find('[data-menu-share]').exists()).toBe(false)
    expect(wrapper.find('[data-menu-pause]').exists()).toBe(false)
  })

  it('attaches a picked file through the agent terminal, next to the chat\'s own composer', async () => {
    wrapper = mountView({ initialUi: 'terminal' })
    await flushPromises()
    const input = wrapper.get('[data-terminal-attach-input]')
    const file = new File(['png'], 'shot.png', { type: 'image/png' })
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
    await input.trigger('change')
    expect(attachFiles).toHaveBeenCalledWith([file])
    expect(wrapper.get('[data-workspace-composer]').find('[data-composer-attach]').exists()).toBe(true)
  })

  it('gives the terminal a key row for the keys a phone keyboard lacks, and keeps focus where it is (S11)', async () => {
    wrapper = mountView({ initialUi: 'terminal' })
    await flushPromises()
    const row = wrapper.get('[data-terminal-keys]')
    expect(row.attributes('role')).toBe('toolbar')
    expect(row.findAll('[data-terminal-key]').map(b => b.text())).toEqual(['Esc', 'Tab', 'Ctrl-C', '↑', '↓'])
    const sent = []
    for (const b of row.findAll('[data-terminal-key]')) { await b.trigger('click'); sent.push(sendKeys.mock.calls.at(-1)[0][0]) }
    expect(sent).toEqual(['\x1b', '\t', '\x03', '\x1b[A', '\x1b[B'])
    const down = new Event('pointerdown', { cancelable: true })
    row.get('[data-terminal-key]').element.dispatchEvent(down)
    expect(down.defaultPrevented).toBe(true)
    // Not in the Workspace, and not for someone who cannot type into the terminal.
    await wrapper.get('[data-view="chat"]').trigger('click')
    expect(wrapper.find('[data-terminal-keys]').exists()).toBe(false)
    wrapper.unmount()
    wrapper = mountView({ initialUi: 'terminal', session: session({ accessRole: 'Viewer' }) })
    await flushPromises()
    expect(wrapper.find('[data-terminal-keys]').exists()).toBe(false)
  })

  it('says a lost connection in words and shows nothing while it is healthy (S3)', async () => {
    wrapper = mountView({ initialUi: 'terminal' })
    await flushPromises()
    const pane = wrapper.findComponent(TerminalPaneStub)
    pane.vm.$emit('status', 'connected')
    await flushPromises()
    expect(wrapper.get('[data-connection-status]').text()).toBe('')
    expect(wrapper.get('[data-connection-status]').classes()).toContain('ok')
    pane.vm.$emit('status', 'disconnected')
    await flushPromises()
    expect(wrapper.get('[data-connection-status]').text()).toBe('Disconnected')
    expect(wrapper.get('[data-connection-status]').attributes('role')).toBe('status')
    pane.vm.$emit('status', 'reconnecting in 2s')
    await flushPromises()
    expect(wrapper.get('[data-connection-status]').text()).toBe('Reconnecting…')
  })

  it('calls the refused connection of a session that is still starting no loss', async () => {
    wrapper = mountView({ initialUi: 'terminal', session: session({ phase: 'Pending' }) })
    await flushPromises()
    wrapper.findComponent(TerminalPaneStub).vm.$emit('status', 'disconnected')
    await flushPromises()
    expect(wrapper.get('[data-connection-status]').text()).toBe('Connecting…')
    expect(wrapper.get('[data-connection-status]').classes()).toContain('pending')
  })

  it('names who shared a share link and as what next to Read-only (S4)', async () => {
    wrapper = mountView({ sharedToken: 'tok', session: session({ accessRole: 'Viewer', sharedBy: 'alice' }) })
    await flushPromises()
    expect(wrapper.get('[data-share-attribution]').text()).toBe('Viewer · shared by alice')
    expect(wrapper.get('.readonly').attributes('aria-label')).toBe('Shared session, read-only')
  })

  it('offers no attach button to a viewer, a share link or a stopped session', async () => {
    for (const props of [{ session: session({ accessRole: 'Viewer' }) }, { sharedToken: 'tok' }, { session: session({ phase: 'Stopped' }) }]) {
      wrapper = mountView({ initialUi: 'terminal', ...props })
      await flushPromises()
      expect(wrapper.find('[data-terminal-attach]').exists(), JSON.stringify(props)).toBe(false)
      wrapper.unmount()
      wrapper = null
    }
  })
})

describe('one-click panes and popover focus in the bottom bar (#648)', () => {
  let wrapper
  beforeEach(() => { vi.clearAllMocks(); mocks.api.listProviderAccounts.mockResolvedValue({}) })
  afterEach(() => wrapper?.unmount())
  const mountView = (props = {}) => mount(TerminalView, {
    props: { session: session(), ...props }, attachTo: document.body,
    global: { stubs: { TerminalPane: true, ShareSessionDialog: { template: '<div><input data-share-field></div>' }, ContinueLocallyDialog: true, FilesPane: true } }
  })

  it('opens and closes Files from the bar for an owner and a viewer alike', async () => {
    for (const s of [session(), session({ accessRole: 'Viewer' })]) {
      wrapper = mountView({ session: s })
      await flushPromises()
      const files = wrapper.get('[data-session-bar] [data-view="files"]')
      expect(files.attributes('aria-pressed')).toBe('false')
      await files.trigger('click')
      await flushPromises()
      expect(files.attributes('aria-pressed')).toBe('true')
      await wrapper.get('[data-session-bar] [data-view="chat"]').trigger('click')
      await flushPromises()
      expect(files.attributes('aria-pressed')).toBe('false')
      wrapper.unmount()
      wrapper = null
    }
  })

  it('moves focus into Share, keeps Tab inside and returns it on Escape', async () => {
    wrapper = mountView()
    await flushPromises()
    const toggle = wrapper.get('[data-share-toggle]')
    await toggle.trigger('click')
    await flushPromises()
    const pop = wrapper.get('[data-share-pop]')
    expect(pop.attributes('role')).toBe('dialog')
    expect(pop.element.contains(document.activeElement)).toBe(true)
    const field = wrapper.get('[data-share-field]')
    field.element.focus()
    await field.trigger('keydown', { key: 'Tab' })
    expect(pop.element.contains(document.activeElement)).toBe(true)
    await field.trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find('[data-share-pop]').exists()).toBe(false)
  })
})

describe('composer row on the bottom bar layout (#648)', () => {
  let wrapper
  afterEach(() => wrapper?.unmount())
  it('shows no connection text in the composer, Stop as the shared icon button, and the state as the bar dot', async () => {
    wrapper = mount(TerminalView, { props: { session: session() }, attachTo: document.body,
      global: { stubs: { TerminalPane: true, ShareSessionDialog: true, ContinueLocallyDialog: true } } })
    await flushPromises()
    const composer = wrapper.get('[data-workspace-composer]')
    expect(composer.find('[data-composer-status]').exists()).toBe(false)
    expect(composer.text()).not.toContain('connecting')
    expect(composer.get('[data-composer-stop]').attributes('aria-label')).toBe('Stop the agent')
    // Send is a round mark only (#665); its name is for screen readers and the tooltip.
    expect(composer.get('[data-composer-send]').text()).toBe('')
    expect(composer.get('[data-composer-send]').attributes('title')).toBe(composer.get('[data-composer-send]').attributes('aria-label'))
    expect(wrapper.get('[data-session-bar] [data-connection-status]').attributes('aria-label')).toBe('Agent: connecting…')
  })
})

// #684 review: closing the ⚠ panel disarms the restart; arrow keys scroll a focused start log.
describe('problems panel (#684)', () => {
  let wrapper
  afterEach(() => wrapper?.unmount())
  it('distinguishes skipped servers from ignored approvals for the owner', async () => {
    const runtimeMcpProblems = [{ name: 'docs', reason: 'token' }, { name: 'search', reason: 'approval' }]
    wrapper = mountTerminal({ session: session({ runtimeMcpProblems }) })
    await flushPromises()
    await wrapper.get('[data-session-problems] button').trigger('click')
    const note = wrapper.get('[data-runtime-mcp]')
    expect(note.text()).toContain('docs — Skipped. Use Bearer ${NAME}')
    expect(note.text()).toContain('search — Automatic approvals ignored')
    await wrapper.setProps({ session: session({ runtimeMcpProblems, accessRole: 'Viewer' }) })
    expect(wrapper.find('[data-runtime-mcp]').exists()).toBe(false)
  })

  it('disarms an armed restart when the panel closes', async () => {
    wrapper = mountTerminal({ session: session({ secretsPendingRestart: true }) })
    await flushPromises()
    const toggle = wrapper.get('[data-session-problems] button')
    await toggle.trigger('click')
    await wrapper.get('[data-secret-restart]').trigger('click')
    expect(wrapper.get('[data-secret-restart]').text()).toContain('Really restart?')
    await toggle.trigger('click')
    await toggle.trigger('click')
    expect(wrapper.get('[data-secret-restart]').text()).toBe('Restart now')
  })

  it('leaves the arrow keys to a focused start log', async () => {
    wrapper = mountTerminal({ session: session({ phase: 'Failed', failureReason: 'line\n'.repeat(80) }) })
    await flushPromises()
    await wrapper.get('[data-session-problems] button').trigger('click')
    const log = wrapper.get('[data-session-problems] [data-session-failure]')
    log.element.focus()
    const event = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    log.element.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(log.element)
  })
})
