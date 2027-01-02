// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import ConnectionsView from './ConnectionsView.vue'

const mocks = vi.hoisted(() => ({
  api: {}, connect: vi.fn(),
  config: { gitEnabled: true, telegramEnabled: true, signalEnabled: false, slackEnabled: false, browserEnabled: true }
}))
vi.mock('../api.js', () => ({ api: mocks.api, config: mocks.config }))
vi.mock('../lib/git-sign-in.js', () => ({ connectGitProvider: mocks.connect }))

async function open(isAdmin = false) {
  const wrapper = mount(ConnectionsView, { attachTo: document.body, global: { provide: { isAdmin: ref(isAdmin) } } })
  await flushPromises()
  return wrapper
}
const row = (wrapper, id) => wrapper.get(`[data-connection="${id}"]`)
const fill = async (wrapper, host, token) => {
  await wrapper.get('[data-server-host]').setValue(host)
  await wrapper.get('[data-server-token]').setValue(token)
  await wrapper.get('[data-add-server]').trigger('submit')
  await flushPromises()
}

beforeEach(() => {
  vi.resetAllMocks()
  document.body.innerHTML = ''
  Object.assign(mocks.api, {
    getCredentialStatus: vi.fn().mockResolvedValue({ anthropicApiKey: true, gitPats: [] }),
    listProviderAccounts: vi.fn().mockResolvedValue({}), getAllowedAgents: vi.fn().mockResolvedValue({ agents: [] }),
    gitProviders: vi.fn().mockResolvedValue([{ id: 'gh', displayName: 'GitHub', connected: false }]),
    mcpServers: vi.fn().mockResolvedValue([]), chatMe: vi.fn().mockResolvedValue({ telegram: { linked: false } }),
    slackMe: vi.fn(), addGitPat: vi.fn().mockResolvedValue({})
  })
})

describe('Connections page', () => {
  it('opens the pane that holds a connection', async () => {
    const wrapper = await open()
    for (const id of ['Claude', 'telegram', 'mcp-new']) await row(wrapper, id).get('button').trigger('click')
    expect(wrapper.emitted('open')).toEqual([['credentials'], ['notifications'], ['mcp']])
    expect(mocks.api.slackMe).not.toHaveBeenCalled()
  })
  it('names what each button is for', async () => {
    expect(row(await open(), 'Claude').get('button').attributes('aria-label')).toBe('Manage: Claude')
  })
  it('starts the Git sign-in directly and shows why it failed', async () => {
    mocks.connect.mockRejectedValue(new Error('No sign-in today'))
    const wrapper = await open()
    await row(wrapper, 'provider-gh').get('button').trigger('click')
    await flushPromises()
    expect(mocks.connect).toHaveBeenCalledWith(expect.objectContaining({ id: 'gh' }), expect.anything())
    expect(row(wrapper, 'provider-gh').get('[role="alert"]').text()).toBe('No sign-in today')
    expect(wrapper.emitted('open')).toBeUndefined()
  })
  it('leads an admin to the license and everyone else to the documentation', async () => {
    expect(row(await open(), 'slack').find('a').attributes('href')).toContain('/chat')
    const admin = await open(true)
    await row(admin, 'slack').get('button').trigger('click')
    expect(admin.emitted('open')).toEqual([['license']])
  })
  it('keeps the way to the notification settings when no chat app is set up', async () => {
    mocks.config.telegramEnabled = false
    try {
      const wrapper = await open()
      await wrapper.get('[data-notification-settings]').trigger('click')
      expect(wrapper.emitted('open')).toEqual([['notifications']])
    } finally { mocks.config.telegramEnabled = true }
  })
  it('jumps to a group and takes the focus along', async () => {
    const wrapper = await open()
    await wrapper.findAll('[data-connections-jumps] button')[3].trigger('click')
    expect(document.activeElement.textContent).toBe('Messages')
  })
  it('keeps the other rows when one request fails, and asks again', async () => {
    mocks.api.mcpServers.mockRejectedValueOnce(new Error('down'))
    const wrapper = await open()
    expect(row(wrapper, 'mcp').attributes('data-state')).toBe('unknown')
    expect(row(wrapper, 'Claude').attributes('data-state')).toBe('on')
    await wrapper.get('[data-connections-failed] button').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-connections-failed]').exists()).toBe(false)
  })
})

describe('Another Git server', () => {
  it('stores the token, empties the field and shows the new row', async () => {
    const wrapper = await open()
    mocks.api.addGitPat.mockImplementation(async () => { mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: [{ id: '1', kind: 'gitlab', host: 'git.example.com' }] }) })
    await fill(wrapper, ' git.example.com ', ' secret ')
    expect(mocks.api.addGitPat).toHaveBeenCalledWith({ kind: 'gitlab', host: 'git.example.com', token: 'secret', expectedId: 'none' })
    expect(wrapper.get('[data-server-token]').element.value).toBe('')
    expect(row(wrapper, 'token-1').text()).toContain('GitLab access token stored')
    expect(wrapper.get('[data-server-added]').text()).toBe('Token stored for git.example.com. The hub has not tried it yet.')
    expect(document.activeElement).toBe(wrapper.get('[data-server-host]').element)
  })
  it('says before saving that a stored token will be replaced', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: [{ id: '1', kind: 'gitlab', host: 'git.example.com' }] })
    const wrapper = await open()
    await wrapper.get('[data-server-host]').setValue('Git.example.com')
    expect(wrapper.get('[data-server-replaces]').text()).toContain('The new one replaces it')
    expect(wrapper.get('[type="submit"]').text()).toBe('Replace token')
  })
  it('keeps what was typed when the hub refuses it', async () => {
    mocks.api.addGitPat.mockRejectedValue(new Error('A token needs the host it belongs to'))
    const wrapper = await open()
    await fill(wrapper, 'https://git.example.com/x', 'secret')
    expect(wrapper.get('[data-server-error]').text()).toBe('A token needs the host it belongs to')
    expect(wrapper.get('[data-server-token]').element.value).toBe('secret')
    expect(document.activeElement).toBe(wrapper.get('[data-server-host]').element)
  })
  it('sends nothing while the stored tokens are unknown, and keeps the input over a retry', async () => {
    mocks.api.getCredentialStatus.mockRejectedValue(new Error('down'))
    const wrapper = await open()
    await fill(wrapper, 'git.example.com', 'secret')
    expect(wrapper.get('[type="submit"]').attributes('disabled')).toBeDefined()
    expect(mocks.api.addGitPat).not.toHaveBeenCalled()
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: [{ id: '1', kind: 'gitlab', host: 'git.example.com' }] })
    await wrapper.get('[data-server-retry]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-server-unknown]').exists()).toBe(false)
    expect(wrapper.get('[data-server-token]').element.value).toBe('secret')
    expect(document.activeElement).toBe(wrapper.get('[data-server-token]').element)
    expect(wrapper.get('[type="submit"]').text()).toBe('Replace token')
  })
  it('stops when the list cannot be read again right before the write', async () => {
    const wrapper = await open()
    mocks.api.getCredentialStatus.mockRejectedValue(new Error('down'))
    await fill(wrapper, 'git.example.com', 'secret')
    expect(mocks.api.addGitPat).not.toHaveBeenCalled()
    expect(wrapper.get('[data-server-host]').element.value).toBe('git.example.com')
    expect(document.activeElement).toBe(wrapper.get('[data-server-retry]').element)
  })
  it('asks once more when a token was stored elsewhere in the meantime', async () => {
    const wrapper = await open()
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: [{ id: '1', kind: 'gitlab', host: 'git.example.com' }] })
    await fill(wrapper, 'git.example.com', 'secret')
    expect(mocks.api.addGitPat).not.toHaveBeenCalled()
    expect(wrapper.get('[data-server-error]').text()).toContain('in the meantime')
    await wrapper.get('[data-add-server]').trigger('submit')
    await flushPromises()
    expect(mocks.api.addGitPat).toHaveBeenCalledTimes(1)
  })
  // The hub's answer has no `error` field, so its raw text must not reach the page.
  const refusal = () => Object.assign(new Error('409 {"title":"Stored credentials changed"}'), { status: 409 })
  const token = { id: '1', kind: 'gitlab', host: 'git.example.com' }
  it.each([
    ['stored', [], [token], 'A token for git.example.com has been stored in the meantime, so yours was not. Press Replace token', 'Replace token'],
    ['removed', [token], [], 'The token for git.example.com has been removed in the meantime, so nothing was replaced.', 'Add server'],
    ['left alone', [], [], 'changed at the same moment, so the token was not stored. Press Add server to try again.', 'Add server']
  ])('explains a refusal by the hub and keeps the input: the token was %s', async (_, before, after, text, button) => {
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: before })
    const wrapper = await open()
    mocks.api.addGitPat.mockImplementationOnce(async () => { mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: after }); throw refusal() })
    await fill(wrapper, 'git.example.com', 'secret')
    expect(wrapper.get('[data-server-error]').text()).toContain(text)
    expect(wrapper.get('[data-server-error]').text()).not.toMatch(/409|[{}]|secret/)
    expect(wrapper.get('[type="submit"]').text()).toBe(button)
    expect([wrapper.get('[data-server-host]').element.value, wrapper.get('[data-server-token]').element.value]).toEqual(['git.example.com', 'secret'])
    expect(document.activeElement).toBe(wrapper.get('[data-server-host]').element)
    expect(wrapper.get('[data-server-added]').text()).toBe('')
    await wrapper.get('[data-add-server]').trigger('submit')
    await flushPromises()
    expect(mocks.api.addGitPat).toHaveBeenLastCalledWith(expect.objectContaining({ expectedId: after[0]?.id ?? 'none' }))
  })
  it('says that nothing was stored when the list is gone after a refusal', async () => {
    const wrapper = await open()
    mocks.api.addGitPat.mockImplementationOnce(async () => { mocks.api.getCredentialStatus.mockRejectedValue(new Error('down')); throw refusal() })
    await fill(wrapper, 'git.example.com', 'secret')
    expect(wrapper.get('[data-server-error]').text()).toContain('was not stored')
    expect(wrapper.get('[data-server-token]').element.value).toBe('secret')
    expect(document.activeElement).toBe(wrapper.get('[data-server-retry]').element)
  })
  it('shows and sends the type a replaced token keeps', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: [{ id: '1', kind: 'forgejo', host: 'git.example.com' }] })
    const wrapper = await open()
    const type = wrapper.get('[data-server-kind]'), host = wrapper.get('[data-server-host]')
    await type.setValue('github')
    await host.setValue('git.example.com')
    expect([type.element.value, type.element.disabled]).toEqual(['forgejo', true])
    expect(document.getElementById(host.attributes('aria-describedby')).closest('[role="status"]').textContent).toContain('A Forgejo token')
    await host.setValue('other.example.com')
    expect([type.element.value, type.element.disabled]).toEqual(['github', false])
    await fill(wrapper, 'git.example.com', 'secret')
    expect(mocks.api.addGitPat).toHaveBeenCalledWith({ kind: 'forgejo', host: 'git.example.com', token: 'secret', expectedId: '1' })
  })
  it('does not report a stored token as failed when only the refresh fails, but locks the form', async () => {
    const wrapper = await open()
    mocks.api.addGitPat.mockImplementation(async () => { mocks.api.getCredentialStatus.mockRejectedValue(new Error('down')) })
    await fill(wrapper, 'git.example.com', 'secret')
    expect(wrapper.find('[data-server-error]').exists()).toBe(false)
    expect(wrapper.get('[data-server-added]').text()).toContain('Token stored')
    expect(wrapper.get('[type="submit"]').attributes('disabled')).toBeDefined()
  })
  it('asks for the missing field instead of sending', async () => {
    const wrapper = await open()
    await fill(wrapper, 'git.example.com', ' ')
    expect(mocks.api.addGitPat).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(wrapper.get('[data-server-token]').element)
  })
})
