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
    expect(mocks.connect).toHaveBeenCalledWith(expect.objectContaining({ id: 'gh' }))
    expect(row(wrapper, 'provider-gh').get('[role="alert"]').text()).toBe('No sign-in today')
    expect(wrapper.emitted('open')).toBeUndefined()
  })
  it('leads an admin to the license and everyone else to the documentation', async () => {
    expect(row(await open(), 'slack').find('a').attributes('href')).toContain('/chat')
    const admin = await open(true)
    await row(admin, 'slack').get('button').trigger('click')
    expect(admin.emitted('open')).toEqual([['license']])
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
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: [{ id: '1', kind: 'gitlab', host: 'git.example.com' }] })
    await fill(wrapper, ' git.example.com ', ' secret ')
    expect(mocks.api.addGitPat).toHaveBeenCalledWith({ kind: 'gitlab', host: 'git.example.com', token: 'secret' })
    expect(wrapper.get('[data-server-token]').element.value).toBe('')
    expect(row(wrapper, 'token-1').text()).toContain('GitLab access token stored')
    expect(wrapper.get('[data-server-added]').text()).toBe('Token stored for git.example.com. The hub has not tried it yet.')
  })
  it('says before saving that a stored token will be replaced', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: [{ id: '1', kind: 'gitlab', host: 'git.example.com' }] })
    const wrapper = await open()
    await wrapper.get('[data-server-host]').setValue('Git.example.com')
    expect(wrapper.get('[data-server-replaces]').text()).toContain('The new one replaces it')
    expect(wrapper.get('[type="submit"]').text()).toBe('Replace token')
  })
  it('keeps what was typed when the hub refuses it', async () => {
    mocks.api.addGitPat.mockRejectedValue(new Error('400 A token needs the host it belongs to'))
    const wrapper = await open()
    await fill(wrapper, 'https://git.example.com/x', 'secret')
    expect(wrapper.get('[data-server-error]').text()).toBe('A token needs the host it belongs to')
    expect(wrapper.get('[data-server-token]').element.value).toBe('secret')
    expect(document.activeElement).toBe(wrapper.get('[data-server-host]').element)
  })
  it('does not report a stored token as failed when only the refresh fails', async () => {
    const wrapper = await open()
    mocks.api.getCredentialStatus.mockRejectedValue(new Error('down'))
    await fill(wrapper, 'git.example.com', 'secret')
    expect(wrapper.find('[data-server-error]').exists()).toBe(false)
    expect(wrapper.get('[data-server-added]').text()).toContain('Token stored')
  })
  it('asks for the missing field instead of sending', async () => {
    const wrapper = await open()
    await fill(wrapper, 'git.example.com', ' ')
    expect(mocks.api.addGitPat).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(wrapper.get('[data-server-token]').element)
  })
})
