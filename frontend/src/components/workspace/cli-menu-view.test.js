// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, onMounted } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { SessionWorkspaceStub } from './session-workspace-stub.js'
import TerminalView from '../TerminalView.vue'

// #112: the agent CLI's own menus show up in the Workspace and can be answered there.
const mocks = vi.hoisted(() => ({
  api: {
    getConversation: vi.fn(), listPermissions: vi.fn().mockResolvedValue([]),
    listSessionMessages: vi.fn().mockResolvedValue([]), decidePermission: vi.fn()
  },
  sendKeys: vi.fn(), submit: vi.fn(), menu: null, activity: null
}))
vi.mock('../../api.js', () => ({ api: mocks.api, getSharedConversation: vi.fn() }))
vi.mock('../../lib/mermaid.js', () => ({ renderMermaidBlocks: vi.fn() }))

const session = { id: 's1', agent: 'Claude', title: 'Work', phase: 'Running', mode: 'Interactive', accessRole: 'Owner' }
const login = {
  kind: 'choice', title: 'Select login method:',
  options: [
    { number: 1, label: 'Claude account with subscription', selected: true },
    { number: 2, label: 'Console account', selected: false }
  ]
}
const wrappers = []
function view() {
  const wrapper = mount(TerminalView, {
    props: { session, initialUi: 'workspace' },
    global: { stubs: {
      SessionWorkspace: SessionWorkspaceStub, ShareSessionDialog: true,
      TerminalPane: defineComponent({
        props: ['kind'], emits: ['status', 'menu', 'activity'],
        setup(props, { emit, expose }) {
          expose({ submitMessage: mocks.submit, interruptAgent: vi.fn(), sendKeys: mocks.sendKeys })
          onMounted(() => {
            emit('status', 'connected')
            if (props.kind === 'agent') {
              mocks.menu = value => emit('menu', value)
              mocks.activity = value => emit('activity', value)
            }
          })
          return () => null
        }
      })
    } }
  })
  wrappers.push(wrapper)
  return wrapper
}
const terminalOpen = wrapper => wrapper.get('[data-view="terminal"]').attributes('aria-pressed') === 'true'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.sendKeys.mockResolvedValue(undefined)
  mocks.api.getConversation.mockResolvedValue({ source: 'native', entries: [], text: '', offset: 0, nextOffset: 0, length: 0 })
})
afterEach(() => { wrappers.splice(0).forEach(wrapper => wrapper.unmount()) })

describe('agent CLI menus in the Workspace', () => {
  it('shows an open question tool\'s whole question and option descriptions, and answers through the screen (#343)', async () => {
    const wrapper = view()
    await flushPromises()
    const question = 'First paragraph the screen lost.\n\nWhich behaviour do you want?'
    mocks.activity({ state: 'waiting', source: 'hooks', reason: 'answer', questions: [{ header: 'Failures', question, multiSelect: false,
      options: [{ label: 'Retry with backoff', description: 'Retry five times' }, { label: 'Fail fast', description: 'Report at once' }] }] })
    await flushPromises()
    // Nothing recognised on screen yet: the question is shown, to be answered in the terminal.
    expect(wrapper.get('[data-cli-menu]').text()).toContain('The agent is asking')
    expect(wrapper.get('[data-cli-title]').text()).toBe(question)
    expect(wrapper.findAll('[data-cli-listed-option]').map(option => option.text())).toEqual(['Retry with backoffRetry five times', 'Fail fastReport at once'])
    expect(wrapper.find('[data-cli-option]').exists()).toBe(false)

    mocks.menu({ kind: 'choice', title: 'Which behaviour do you want?', options: [
      { number: 1, label: 'Retry with backoff', selected: true }, { number: 2, label: 'Fail fast', selected: false },
      { number: 3, label: 'Type something.', selected: false, freeText: true }] })
    await flushPromises()
    expect(wrapper.get('[data-cli-header]').text()).toBe('Failures')
    expect(wrapper.get('[data-cli-title]').text()).toBe(question)
    expect(wrapper.get('[data-cli-option="2"] [data-cli-option-description]').text()).toBe('Report at once')
    await wrapper.get('[data-cli-option="2"]').trigger('click')
    expect(mocks.sendKeys).toHaveBeenCalledWith(['\x1b[B', '\r'])

    mocks.activity({ state: 'working', source: 'hooks' })
    mocks.menu(null)
    await flushPromises()
    expect(wrapper.find('[data-cli-menu]').exists()).toBe(false)
  })

  it('offers choices with the terminal closed and waits for the screen to leave the menu', async () => {
    const wrapper = view()
    await flushPromises()
    expect(wrapper.find('[data-cli-menu]').exists()).toBe(false)
    expect(terminalOpen(wrapper)).toBe(false)

    mocks.menu(login)
    await flushPromises()
    // #344: the login method menu is the sign-in's first step, and says so.
    expect(wrapper.get('[data-cli-menu]').text()).toContain('Sign in to the agent CLI')
    expect(wrapper.get('[data-cli-menu]').text()).toContain('Select login method:')
    expect(terminalOpen(wrapper)).toBe(false)

    await wrapper.get('[data-cli-option="2"]').trigger('click')
    expect(mocks.sendKeys).toHaveBeenCalledWith(['\x1b[B', '\r'])

    expect(wrapper.find('[data-cli-menu]').exists()).toBe(true)
    mocks.menu(null)
    await flushPromises()
    expect(wrapper.find('[data-cli-menu]').exists()).toBe(false)
    expect(terminalOpen(wrapper)).toBe(false)
  })

  it('cancels with Esc', async () => {
    const wrapper = view()
    await flushPromises()
    mocks.menu(login)
    await flushPromises()
    await wrapper.get('[data-cli-cancel]').trigger('click')
    expect(mocks.sendKeys).toHaveBeenCalledWith(['\x1b'])
  })

  it('leaves the explicitly opened terminal open when the menu goes', async () => {
    const wrapper = view()
    await flushPromises()
    mocks.menu(login)
    await flushPromises()
    await wrapper.get('[data-cli-open-terminal]').trigger('click')
    expect(terminalOpen(wrapper)).toBe(true)
    mocks.menu(null)
    await flushPromises()
    expect(terminalOpen(wrapper)).toBe(true)
  })

  it('refuses a composer message while a menu is open and keeps the draft, then sends once it is gone', async () => {
    mocks.submit.mockResolvedValue(undefined)
    const wrapper = view()
    await flushPromises()
    mocks.menu(login)
    await flushPromises()
    await wrapper.get('[data-workspace-composer] textarea').setValue('Fix the tests')
    await wrapper.get('[data-workspace-composer]').trigger('submit')
    await flushPromises()
    expect(mocks.submit).not.toHaveBeenCalled()
    expect(wrapper.get('[data-workspace-composer] [role=alert]').text()).toContain('showing a menu')
    expect(wrapper.get('[data-workspace-composer] textarea').element.value).toBe('Fix the tests')

    mocks.menu(null)
    await flushPromises()
    expect(wrapper.find('[data-workspace-composer] [role=alert]').exists()).toBe(false)
    await wrapper.get('[data-workspace-composer]').trigger('submit')
    await flushPromises()
    expect(mocks.submit).toHaveBeenCalledWith('Fix the tests', undefined)
  })

  it('answers a free-text entry from a text field and shows the whole question (#250)', async () => {
    const question = 'Before I refactor the upload path I need to know how you want failures handled. '.repeat(3) + 'Which behaviour do you want?'
    const wrapper = view()
    await flushPromises()
    mocks.menu({ kind: 'choice', title: question, partial: false, options: [
      { number: 1, label: 'Retry with backoff', selected: true },
      { number: 2, label: 'Type something.', selected: false, freeText: true },
      { number: 3, label: 'Chat about this', selected: false }
    ] })
    await flushPromises()
    expect(wrapper.get('[data-cli-title]').text()).toBe(question)
    expect(wrapper.find('[data-cli-option="2"]').exists()).toBe(false)
    const field = wrapper.get('[data-cli-free-text="2"] textarea')
    expect(field.attributes('placeholder')).toBe('Type something.')
    expect(wrapper.get('[data-cli-free-text="2"] button').attributes('disabled')).toBeDefined()

    await field.setValue('Retry, but tell me\nwhen it gives up')
    await field.trigger('keydown', { key: 'Enter' })
    expect(mocks.sendKeys).toHaveBeenCalledWith(['\x1b[B', '\x1b[200~Retry, but tell me\nwhen it gives up\x1b[201~', '\r'])
    expect(field.element.value).toBe('')
  })

  it('moves a multi-select list on with its step button and submits a review (#284)', async () => {
    const wrapper = view()
    await flushPromises()
    mocks.menu({ kind: 'choice', title: 'Which checks?', partial: false, step: { label: 'Submit', selected: false, after: 2 }, options: [
      { number: 1, label: '[✔] Unit tests', selected: true },
      { number: 2, label: '[ ] Lint', selected: false },
      { number: 3, label: 'Chat about this', selected: false }
    ] })
    await flushPromises()
    expect(wrapper.get('[data-cli-menu]').text()).toContain('Tick what applies, then Submit.')
    await wrapper.get('[data-cli-step]').trigger('click')
    expect(mocks.sendKeys).toHaveBeenLastCalledWith(['\x1b[B', '\x1b[B', '\r'])
    await wrapper.get('[data-cli-option="3"]').trigger('click')
    expect(mocks.sendKeys).toHaveBeenLastCalledWith(['\x1b[B', '\x1b[B', '\x1b[B', '\r'])

    mocks.menu({ kind: 'confirm', title: 'Review your answers', options: [], details: ['Checks: Unit tests, Lint'] })
    await flushPromises()
    expect(wrapper.get('[data-cli-confirm]').text()).toContain('Checks: Unit tests, Lint')
    await wrapper.get('[data-cli-submit]').trigger('click')
    expect(mocks.sendKeys).toHaveBeenLastCalledWith(['\r'])
  })

  it('points at the terminal for a prompt that wants typed input, without buttons', async () => {
    const wrapper = view()
    await flushPromises()
    mocks.menu({ kind: 'input', title: 'Login', options: [] })
    await flushPromises()
    expect(wrapper.get('[data-cli-menu]').text()).toContain('waiting for input')
    expect(wrapper.find('[data-cli-option]').exists()).toBe(false)
    expect(terminalOpen(wrapper)).toBe(false)
    await wrapper.get('[data-cli-open-terminal]').trigger('click')
    expect(terminalOpen(wrapper)).toBe(true)
  })
})


describe('CLI sign-in in Workspace', () => {
  it('sends a secret directly to the PTY, clears the field, and reports the CLI outcome', async () => {
    const wrapper = view()
    await flushPromises()
    mocks.menu({ kind: 'signin', mode: 'code', status: 'waiting', url: 'https://example.com/authorize', options: [] })
    await flushPromises()
    const link = wrapper.get('[data-cli-signin-open]')
    expect(link.attributes('target')).toBe('_blank')
    expect(link.attributes('rel')).toContain('noopener')
    await wrapper.get('[data-workspace-composer] textarea').setValue('Run checks')
    await wrapper.get('[data-workspace-composer]').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[data-workspace-composer] [role=alert]').text()).toContain('Finish signing in above')
    await wrapper.get('[data-cli-signin-code]').setValue('example-authorization-code')
    await wrapper.get('[data-cli-signin] form').trigger('submit')
    await flushPromises()
    expect(mocks.sendKeys).toHaveBeenCalledWith(['\x1b[200~example-authorization-code\x1b[201~', '\r'])
    expect(mocks.submit).not.toHaveBeenCalled()
    expect(wrapper.get('[data-workspace-composer] textarea').element.value).toBe('Run checks')
    expect(wrapper.get('[data-cli-signin-code]').element.value).toBe('')
    expect(terminalOpen(wrapper)).toBe(false)
    mocks.menu({ kind: 'signin', mode: 'outcome', status: 'failed', retry: true, options: [] })
    await flushPromises()
    expect(wrapper.get('[data-cli-signin]').text()).toContain('Sign-in failed')
    expect(wrapper.get('[data-cli-signin] .primary').text()).toBe('Try again')
    await wrapper.get('[data-cli-signin-retry]').trigger('click')
    expect(mocks.sendKeys).toHaveBeenLastCalledWith(['\r'])
  })
  // #344: one primary action per step, in the CLI's words; the rest are links.
  it('makes the page the primary action until it is opened, then the code field', async () => {
    const wrapper = view()
    await flushPromises()
    mocks.menu({ kind: 'signin', mode: 'code', status: 'waiting', url: 'https://example.com/authorize', options: [] })
    await flushPromises()
    const card = wrapper.get('[data-cli-signin]')
    const primaries = () => card.findAll('.primary').map(element => element.text())
    expect(card.get('.title').text()).toBe('Sign in to Claude Code')
    expect(primaries()).toEqual(['Open sign-in page'])
    expect(card.findAll('button:not(.link)').map(button => button.text())).toEqual(['Send code'])
    expect(card.findAll('.secondary .link').map(button => button.text())).toEqual(['Open terminal', 'Cancel (Esc)'])
    await card.get('[data-cli-signin-open]').trigger('click')
    expect(primaries()).toEqual(['Send code'])
    expect(card.get('[data-cli-signin-open]').text()).toBe('Open again')
    // A new address (Retry, /login again) starts over at the page.
    mocks.menu({ kind: 'signin', mode: 'code', status: 'waiting', url: 'https://example.com/authorize?again=1', options: [] })
    await flushPromises()
    expect(primaries()).toEqual(['Open sign-in page'])

    mocks.menu({ kind: 'signin', mode: 'device', status: 'waiting', url: 'https://example.com/device', code: 'ABCD-12345', options: [] })
    await flushPromises()
    expect(primaries()).toEqual(['Open sign-in page'])
    expect(card.get('[data-cli-device-code]').text()).toBe('ABCD-12345')
    expect(card.get('[data-cli-signin-copy]').classes()).toContain('link')
    expect(card.find('[data-cli-signin-code]').exists()).toBe(false)
    mocks.menu({ kind: 'signin', mode: 'outcome', status: 'succeeded', confirm: true, options: [] })
    await flushPromises()
    expect(primaries()).toEqual(['Continue'])
    await card.get('[data-cli-signin-continue]').trigger('click')
    expect(mocks.sendKeys).toHaveBeenLastCalledWith(['\r'])
  })
  it('rejects control characters and clears secrets when a new login screen appears', async () => {
    const wrapper = view()
    await flushPromises()
    mocks.menu({ kind: 'signin', mode: 'code', status: 'waiting', url: 'https://example.com/authorize', options: [] })
    await flushPromises()
    await wrapper.get('[data-cli-signin-code]').setValue('example\x1b[31m')
    await wrapper.get('[data-cli-signin] form').trigger('submit')
    await flushPromises()
    expect(mocks.sendKeys).not.toHaveBeenCalled()
    expect(wrapper.get('[data-cli-signin] [role=alert]').text()).toContain('single code')
    mocks.menu({ kind: 'signin', mode: 'code', status: 'waiting', url: 'https://example.com/authorize?new=true', options: [] })
    await flushPromises()
    expect(wrapper.get('[data-cli-signin-code]').element.value).toBe('')
  })
  it('cancels a sign-in prompt that ignores Esc with Ctrl+C', async () => {
    const wrapper = view()
    await flushPromises()
    mocks.menu({ kind: 'signin', mode: 'code', status: 'waiting', url: 'https://example.com/authorize', cancel: 'interrupt', options: [] })
    await flushPromises()
    const cancel = wrapper.findAll('[data-cli-signin] button').find(button => button.text().startsWith('Cancel'))
    expect(cancel.text()).toBe('Cancel (Ctrl+C)')
    await cancel.trigger('click')
    expect(mocks.sendKeys).toHaveBeenLastCalledWith(['\x03'])
    mocks.menu({ kind: 'signin', mode: 'code', status: 'waiting', url: 'https://example.com/authorize', options: [] })
    await flushPromises()
    await wrapper.findAll('[data-cli-signin] button').find(button => button.text() === 'Cancel (Esc)').trigger('click')
    expect(mocks.sendKeys).toHaveBeenLastCalledWith(['\x1b'])
  })
})
