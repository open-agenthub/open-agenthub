// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import TerminalView from './TerminalView.vue'
import AccountDialog from './AccountDialog.vue'

// #289: a connected provider that refused to renew its grant leaves the session without a token;
// the session and the account page say so and offer the sign-in.
const mocks = vi.hoisted(() => ({
  api: {
    gitProviders: vi.fn(), gitConnectUrl: vi.fn(), gitDisconnect: vi.fn(),
    getConversation: vi.fn().mockResolvedValue({ source: 'scrollback', entries: [], text: '', nextOffset: 0, length: 0 }),
    listPermissions: vi.fn().mockResolvedValue([]), listSessionMessages: vi.fn().mockResolvedValue([]),
    listProviderAccounts: vi.fn().mockResolvedValue({}), sessionFileCapabilities: vi.fn().mockResolvedValue({}),
    listSessionFiles: vi.fn().mockResolvedValue([]), getFilePresentation: vi.fn().mockResolvedValue(null)
  }
}))
vi.mock('../api.js', () => ({ api: mocks.api, config: {}, getSharedConversation: vi.fn(), sessionEventsUrl: () => 'ws://example.com/x' }))

const refused = { id: 'gitlab', type: 'gitlab', displayName: 'GitLab', connected: true, needsSignIn: true, username: 'owner' }
const fine = { id: 'github', type: 'github', displayName: 'GitHub', connected: true, needsSignIn: false }
const session = { id: 's1', title: 'Coder', phase: 'Running', mode: 'Interactive', accessRole: 'Owner', browser: { phase: 'Stopped' }, repos: [{ url: 'https://gitlab.example.com/group/project.git', providerId: 'gitlab' }] }

afterEach(() => vi.unstubAllGlobals())

beforeEach(() => {
  vi.clearAllMocks()
  mocks.api.gitProviders.mockResolvedValue([refused, fine])
  mocks.api.gitConnectUrl.mockResolvedValue({ url: 'https://gitlab.example.com/oauth/authorize?state=x' })
})

// #684: an entry of the session's ⚠ problems indicator, not a line above the conversation.
describe('the problems entry', () => {
  const mountTerminal = props => mount(TerminalView, { props, attachTo: document.body,
    global: { stubs: { TerminalPane: true, ShareSessionDialog: true, ContinueLocallyDialog: true } } })

  it.each([['Interactive', 'Running'], ['Scheduled', 'Scheduled']])(
    'names the provider and offers sign-in for a %s session', async (mode, phase) => {
    const wrapper = mountTerminal({ session: { ...session, mode, phase } })
    await flushPromises()
    expect(wrapper.get('[data-session-problems] button').attributes('aria-label')).toBe('1 session problem')
    const entry = wrapper.get('[data-session-problems] [data-git-sign-in="gitlab"]')
    expect(entry.text()).toContain('GitLab no longer accepts your stored sign-in')
    expect(entry.text()).toContain('without a restart')
    expect(wrapper.find('[data-git-sign-in="github"]').exists()).toBe(false)
    await entry.get('[data-git-sign-in-button]').trigger('click')
    await flushPromises()
    expect(mocks.api.gitConnectUrl).toHaveBeenCalledWith('gitlab')
    wrapper.unmount()
  })

  it('stays silent for a session that does not use the refused provider, and asks nothing without providers or rights', async () => {
    const other = mountTerminal({ session: { ...session, id: 's2', repos: [{ url: 'https://github.com/a/b.git', providerId: 'github' }] } })
    await flushPromises()
    expect(other.find('[data-git-sign-in]').exists()).toBe(false)
    other.unmount()

    mocks.api.gitProviders.mockClear()
    const plain = mountTerminal({ session: { ...session, id: 's3', repos: [{ url: 'https://example.com/a.git' }] } })
    const viewer = mountTerminal({ session: { ...session, id: 's4', accessRole: 'Viewer' } })
    await flushPromises()
    expect(mocks.api.gitProviders).not.toHaveBeenCalled()
    expect(viewer.find('[data-session-problems]').exists()).toBe(false)
    plain.unmount(); viewer.unmount()
  })
})

describe('Settings → Account', () => {
  it('warns before requesting unrestricted access and lets the owner cancel', async () => {
    mocks.api.gitProviders.mockResolvedValue([{ id: 'work', type: 'forgejo', displayName: 'Work', connected: false }])
    const wrapper = mount(AccountDialog, { props: { embedded: true } })
    await flushPromises()
    await wrapper.get('button.primary').trigger('click')
    expect(wrapper.get('dialog').text()).toMatch(/unrestricted.*scoped personal access token.*dedicated account/)
    await wrapper.get('dialog button[type=button]').trigger('click')
    expect(mocks.api.gitConnectUrl).not.toHaveBeenCalled()
    await wrapper.get('button.primary').trigger('click')
    await wrapper.get('dialog form').trigger('submit')
    expect(mocks.api.gitConnectUrl).toHaveBeenCalledWith('work')
    wrapper.unmount()
  })

  it('disconnects only the confirmed provider', async () => {
    mocks.api.gitProviders.mockResolvedValueOnce([refused])
    const wrapper = mount(AccountDialog, { props: { embedded: true } })
    await flushPromises()
    await wrapper.get('.prov button.danger').trigger('click')
    expect(mocks.api.gitDisconnect).not.toHaveBeenCalled()
    await wrapper.get('dialog form').trigger('submit')
    expect(mocks.api.gitDisconnect).toHaveBeenCalledWith(refused.id)
    wrapper.unmount()
  })

  it('shows a refused grant as needing a new sign-in', async () => {
    const wrapper = mount(AccountDialog, { props: { embedded: true } })
    await flushPromises()
    expect(wrapper.get('[data-git-needs-sign-in="gitlab"]').text()).toContain('sign in again')
    expect(wrapper.text()).toContain('Sign in again')
  })
})
