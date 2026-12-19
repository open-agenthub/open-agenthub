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
    expect(bar.querySelector('[data-open-workspace]')).not.toBeNull()
    expect(bar.querySelector('[data-share-toggle]')).not.toBeNull()
    expect([...bar.querySelectorAll('button')].some(b => b.getAttribute('aria-label') === 'Pause')).toBe(true)
    for (const hook of ['data-account-select', 'data-open-files', 'data-send-message-toggle', 'data-edit-session',
      'data-continue-locally-toggle', 'data-provider-switch-open'])
      expect(bar.querySelector(`[${hook}]`), hook).toBeNull()
    // The long e-mail is nowhere in the bar's row; the menu shows it in full.
    expect(bar.textContent).not.toContain(longEmail)
    const panel = wrapper.get('[data-session-menu-panel]')
    expect(panel.get('[data-account-identity]').text()).toBe(longEmail)
    for (const hook of ['data-account-select', 'data-open-files', 'data-send-message-toggle', 'data-edit-session',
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

  it('gives a viewer the view switch, the read-only model and Files only', async () => {
    mocks.api.sessionModels.mockResolvedValueOnce({ selected: 'model-a', switchMode: 'live', canSwitch: false, models: [] })
    wrapper = mountTerminal({ session: session({ accessRole: 'Viewer' }) })
    await flushPromises()
    const bar = barOnly(wrapper)
    expect(bar.querySelector('[data-share-toggle]')).toBeNull()
    // No composer for a viewer: the model is read-only in the conversation's toolbar (#579).
    expect(bar.querySelector('[data-model-switch]')).toBeNull()
    expect(wrapper.find('[data-workspace-composer]').exists()).toBe(false)
    expect(wrapper.get('.conversation-toolbar').find('[data-model-readonly]').exists()).toBe(true)
    expect(wrapper.find('[data-model-switch-toggle]').exists()).toBe(false)
    expect(wrapper.find('[data-auto-approve-toggle]').exists()).toBe(false)
    expect(bar.textContent).toContain('Read-only')
    const items = wrapper.get('[data-session-menu-panel]').findAll('button').map(b => b.text())
    expect(items).toEqual(['Files'])
  })

  it('gives a shared-link reader no account, model switch or management', async () => {
    wrapper = mountTerminal({ sharedToken: 'tok', session: session({ accessRole: 'Viewer' }) })
    await flushPromises()
    expect(wrapper.find('[data-model-switch]').exists()).toBe(false)
    expect(wrapper.find('[data-share-toggle]').exists()).toBe(false)
    expect(wrapper.get('[data-session-menu-panel]').findAll('button').map(b => b.text())).toEqual(['Files'])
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
    expect(toggle.attributes('aria-label')).toBe('Session details and actions — 1 open message')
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

  it('names the session in the bar only where no sidebar shows it', async () => {
    wrapper = mountView()
    await flushPromises()
    expect(wrapper.get('[data-bar-title]').classes()).not.toContain('shown')
    await wrapper.setProps({ showTitle: true })
    expect(wrapper.get('[data-bar-title]').classes()).toContain('shown')
    expect(wrapper.get('[data-bar-title] .title').text()).toBe('Coder')
    expect(wrapper.get('[data-bar-status]').text()).toBe('Running')
  })

  it('opens the navigation from the bar, except behind a share link', async () => {
    wrapper = mountView({ navigationOpen: true })
    await flushPromises()
    const toggle = wrapper.get('[data-navigation-toggle]')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(toggle.attributes('aria-controls')).toBe('app-sidebar')
    await toggle.trigger('click')
    expect(wrapper.emitted('navigation')).toHaveLength(1)
    wrapper.unmount()
    wrapper = mountView({ sharedToken: 'tok', session: session({ accessRole: 'Viewer', sharedBy: 'alice' }) })
    await flushPromises()
    expect(wrapper.find('[data-navigation-toggle]').exists()).toBe(false)
    expect(wrapper.get('[data-bar-title]').classes()).toContain('shown')
    expect(wrapper.get('[data-shared-info]').text()).toBe('Shared session · Viewer · shared by alice')
  })

  it('keeps what the header said about the session in the menu', async () => {
    wrapper = mountView({ session: session({ repos: [{ url: 'https://example.com/acme/billing.git' }], schedule: '0 6 * * *',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(), sharedBy: 'bob', accessRole: 'Collaborator' }) })
    await flushPromises()
    const info = wrapper.get('[data-session-menu-panel] [data-session-info]').text()
    for (const part of ['Coder', 'Interactive', 'Claude / Subscription', 'billing', '0 6 * * *', 'expires in', 'shared by bob'])
      expect(info, part).toContain(part)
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

  it('has no composer in the terminal and attaches a picked file through the agent terminal', async () => {
    wrapper = mountView({ initialUi: 'terminal' })
    await flushPromises()
    expect(wrapper.find('[data-workspace-composer]').exists()).toBe(false)
    expect(wrapper.find('input[placeholder="Message the agent…"]').exists()).toBe(false)
    const input = wrapper.get('[data-terminal-attach-input]')
    const file = new File(['png'], 'shot.png', { type: 'image/png' })
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
    await input.trigger('change')
    expect(attachFiles).toHaveBeenCalledWith([file])
    // The Workspace keeps its composer and has its own attach button.
    await wrapper.get('[data-open-workspace]').trigger('click')
    expect(wrapper.find('[data-terminal-attach]').exists()).toBe(false)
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
    await wrapper.get('[data-open-workspace]').trigger('click')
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

  it('toggles Files from the bar for an owner and a viewer alike', async () => {
    for (const s of [session(), session({ accessRole: 'Viewer' })]) {
      wrapper = mountView({ session: s })
      await flushPromises()
      const files = wrapper.get('[data-session-bar] [data-bar-files]')
      expect(files.attributes('aria-pressed')).toBe('false')
      await files.trigger('click')
      await flushPromises()
      expect(files.attributes('aria-pressed')).toBe('true')
      expect(wrapper.find('[data-files-close]').exists()).toBe(true)
      await files.trigger('click')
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
