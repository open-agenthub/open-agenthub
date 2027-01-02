// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ShareSessionDialog from './ShareSessionDialog.vue'

// Only the dialog is imported here: the sharing-ui suite also mounts the shared-session page,
// and the MCP-policy regression below has to stay provable on its own.
const apiMocks = vi.hoisted(() => ({
  api: {
    listSessionShares: vi.fn(),
    createShareUser: vi.fn(), updateShareUser: vi.fn(), deleteShareUser: vi.fn(),
    createShareLink: vi.fn(), updateShareLink: vi.fn(), deleteShareLink: vi.fn(),
    updateMcpPolicy: vi.fn(), mcpServers: vi.fn(), listProjects: vi.fn(),
    findShareRecipients: vi.fn().mockResolvedValue([]),
    listShareGroups: vi.fn().mockResolvedValue([]), upsertShareGroup: vi.fn(), deleteShareGroup: vi.fn(),
    getCredentialStatus: vi.fn(), switchSessionGitPats: vi.fn()
  }
}))

vi.mock('../api.js', () => ({ api: apiMocks.api }))

const session = { id: 's1', title: 'Owner session' }

// Every dialog is unmounted after its test, which clears its 250 ms recipient lookup (#518). The
// license tests type 'carol' and 'nobody' with real timers; left mounted, that lookup stayed
// pending, and on a loaded machine it landed inside a picker test after vi.clearAllMocks(), as a
// second findShareRecipients call. Timers go back to real here too, so a picker test that fails
// before its own cleanup cannot leave fake timers to the next one.
enableAutoUnmount(afterEach)
afterEach(() => { vi.useRealTimers() })

describe('ShareSessionDialog MCP policy', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.api.updateMcpPolicy.mockResolvedValue({})
    apiMocks.api.createShareLink.mockResolvedValue({})
  })

  it('prefills the policy from the overview key the backend actually uses (mcpPolicy)', async () => {
    // The dialog used to read `policy`; the textareas came up empty on every open and saving one
    // restriction silently dropped the others.
    apiMocks.api.listSessionShares.mockResolvedValue({
      users: [],
      links: [],
      mcpPolicy: { blockedServers: ['filesystem', 'github'], blockedTools: ['mcp__github__create_issue'] }
    })
    const wrapper = mount(ShareSessionDialog, { props: { session } })
    await flushPromises()

    expect(wrapper.get('input[value="filesystem"]').element.checked).toBe(true)
    expect(wrapper.get('input[value="github"]').element.checked).toBe(true)
    expect(wrapper.text()).toContain('not found in this session now')
    expect(wrapper.get('[data-blocked-tools]').element.value).toBe('mcp__github__create_issue')

    await wrapper.get('[data-blocked-servers]').setValue('slack')
    await wrapper.findAll('button').find(b => b.text() === 'Save MCP policy').trigger('click')
    await flushPromises()

    expect(apiMocks.api.updateMcpPolicy).toHaveBeenCalledWith('s1', {
      blockedServers: ['filesystem', 'github', 'slack'],
      blockedTools: ['mcp__github__create_issue']
    })
  })

  it('combines inline, selected library and project names, preserving exact names', async () => {
    apiMocks.api.listSessionShares.mockResolvedValue({ mcpPolicy: { blockedServers: ['old', 'a,b'] } })
    apiMocks.api.mcpServers.mockResolvedValue([{ id: 'm', name: 'catalog' }, { id: 'other', name: 'unused' }])
    apiMocks.api.listProjects.mockResolvedValue([{ id: 'p', mcpServers: [{ name: 'catalog' }, { name: 'reports' }] }])
    const wrapper = mount(ShareSessionDialog, { props: { session: {
      ...session, projectId: 'p', mcpServerIds: ['m'], mcpConfigJson: '{"mcpServers":{"inline":{}}}'
    } } })
    await flushPromises()
    expect(wrapper.findAll('input[value="catalog"]')).toHaveLength(1)
    expect(wrapper.find('input[value="unused"]').exists()).toBe(false)
    await wrapper.get('input[value="old"]').setValue(false)
    for (const name of ['inline', 'catalog', 'reports', 'agenthub_files'])
      await wrapper.get(`input[value="${name}"]`).setValue(true)
    await wrapper.get('[data-blocked-servers]').setValue('reports\nextra')
    await wrapper.findAll('button').find(b => b.text() === 'Save MCP policy').trigger('click')
    await flushPromises()
    expect(apiMocks.api.updateMcpPolicy).toHaveBeenCalledWith('s1', {
      blockedServers: ['a,b', 'inline', 'catalog', 'reports', 'agenthub_files', 'extra'], blockedTools: []
    })
  })

  it('keeps saved blocks even if the library is unavailable', async () => {
    apiMocks.api.listSessionShares.mockResolvedValue({ mcpPolicy: { blockedServers: ['reports'] } })
    apiMocks.api.mcpServers.mockRejectedValueOnce(new Error())
    const wrapper = mount(ShareSessionDialog, { props: { session: { ...session, mcpServerIds: ['m'] } } })
    await flushPromises()
    expect(wrapper.text()).toContain('could not verify')
    expect(wrapper.get('input[value="reports"]').element.checked).toBe(true)
    expect(wrapper.get('[data-share-secrets-note]').element.closest('details')).toBeNull()
  })

  it('keeps unsaved checks, removals and typed rules when adding a person', async () => {
    apiMocks.api.listSessionShares.mockResolvedValueOnce({ mcpPolicy: { blockedServers: ['old'], blockedTools: ['mcp__old__read'] } })
      .mockResolvedValue({ mcpPolicy: { blockedServers: ['old', 'elsewhere'], blockedTools: ['mcp__old__read', 'mcp__other__write'] } })
    apiMocks.api.createShareUser.mockResolvedValue({})
    const wrapper = mount(ShareSessionDialog, { props: { session } })
    await flushPromises()
    expect(wrapper.get('[data-share-secrets-note]').text()).toContain('Viewers can read the conversation and the live terminal')
    await wrapper.get('input[value="old"]').setValue(false)
    await wrapper.get('input[value="agenthub_files"]').setValue(true)
    await wrapper.get('[data-blocked-servers]').setValue('extra')
    await wrapper.get('[data-blocked-tools]').setValue('mcp__notes__write')
    await wrapper.get('[role="combobox"]').setValue('alex')
    await wrapper.findAll('button').find(b => b.text() === 'Add').trigger('click')
    await flushPromises()
    expect(wrapper.get('input[value="old"]').element.checked).toBe(false)
    expect(wrapper.get('input[value="agenthub_files"]').element.checked).toBe(true)
    expect(wrapper.get('input[value="elsewhere"]').element.checked).toBe(true)
    await wrapper.findAll('button').find(b => b.text() === 'Save MCP policy').trigger('click')
    await flushPromises()
    expect(apiMocks.api.updateMcpPolicy).toHaveBeenCalledWith('s1', {
      blockedServers: ['elsewhere', 'agenthub_files', 'extra'], blockedTools: ['mcp__other__write', 'mcp__notes__write']
    })
  })

  it('reads again on Save and keeps a second window’s changes to both lists', async () => {
    apiMocks.api.listSessionShares.mockResolvedValueOnce({ mcpPolicy: { blockedServers: ['removed'], blockedTools: ['old'] } })
      .mockResolvedValue({ mcpPolicy: { blockedServers: ['elsewhere'], blockedTools: ['new'] } })
    const wrapper = mount(ShareSessionDialog, { props: { session } })
    await flushPromises()
    await wrapper.get('input[value="agenthub_browser"]').setValue(true)
    await wrapper.get('[data-blocked-tools]').setValue('old\nextra')
    await wrapper.findAll('button').find(b => b.text() === 'Save MCP policy').trigger('click')
    await flushPromises()
    expect(apiMocks.api.updateMcpPolicy).toHaveBeenCalledWith('s1', {
      blockedServers: ['elsewhere', 'agenthub_browser'], blockedTools: ['new', 'extra']
    })
  })

  it('keeps the draft and refuses to save if the current policy cannot be read', async () => {
    apiMocks.api.listSessionShares.mockResolvedValueOnce({ mcpPolicy: null }).mockRejectedValueOnce(new Error())
    const wrapper = mount(ShareSessionDialog, { props: { session } })
    await flushPromises()
    await wrapper.get('input[value="agenthub_network"]').setValue(true)
    await wrapper.findAll('button').find(b => b.text() === 'Save MCP policy').trigger('click')
    await flushPromises()
    expect(apiMocks.api.updateMcpPolicy).not.toHaveBeenCalled()
    expect(wrapper.get('input[value="agenthub_network"]').element.checked).toBe(true)
    expect(wrapper.text()).toContain('Nothing was saved')
  })

  it('disables the whole policy through the write and reload, then restores focus', async () => {
    const write = Promise.withResolvers()
    const reload = Promise.withResolvers()
    apiMocks.api.listSessionShares.mockResolvedValue({ mcpPolicy: null })
    apiMocks.api.updateMcpPolicy.mockReturnValueOnce(write.promise)
    const wrapper = mount(ShareSessionDialog, { props: { session }, attachTo: document.body })
    await flushPromises()
    const button = wrapper.get('.policy button')
    await button.trigger('click')
    expect(wrapper.get('.policy').element.disabled).toBe(true)
    await flushPromises()
    expect(button.text()).toBe('Saving…')
    apiMocks.api.listSessionShares.mockReturnValueOnce(reload.promise)
    write.resolve()
    await flushPromises()
    expect(wrapper.get('.policy').element.disabled).toBe(true)
    reload.resolve({ mcpPolicy: null })
    await flushPromises()
    expect(wrapper.get('.policy').element.disabled).toBe(false)
    expect(document.activeElement).toBe(button.element)
  })

  it('ignores a pending policy read when the dialog moves to another session', async () => {
    const read = Promise.withResolvers()
    apiMocks.api.listSessionShares.mockResolvedValue({ mcpPolicy: null })
    const wrapper = mount(ShareSessionDialog, { props: { session } })
    await flushPromises()
    apiMocks.api.listSessionShares.mockReturnValueOnce(read.promise)
    await wrapper.get('.policy button').trigger('click')
    await wrapper.setProps({ session: { ...session, id: 's2' } })
    await flushPromises()
    await wrapper.get('input[value="agenthub_files"]').setValue(true)
    read.resolve({ mcpPolicy: null })
    await flushPromises()
    expect(apiMocks.api.updateMcpPolicy).not.toHaveBeenCalled()
    expect(apiMocks.api.listSessionShares).toHaveBeenCalledTimes(3)
    expect(wrapper.get('input[value="agenthub_files"]').element.checked).toBe(true)
  })

  it.each(['Cursor', 'OpenClaw'])('shows %s capabilities and preserves saved tool rules', async agent => {
    apiMocks.api.listSessionShares.mockResolvedValue({ users: [], links: [],
      mcpPolicy: { blockedServers: [], blockedTools: ['mcp__docs__write'] } })
    const wrapper = mount(ShareSessionDialog, { props: { session: { ...session, agent } } })
    await flushPromises()
    expect(wrapper.get('[data-blocked-tools]').element.disabled).toBe(true)
    expect(wrapper.text()).toContain(`Tool-level restrictions are not available for ${agent}`)
    expect(wrapper.text()).toContain('Restart the session')
    await wrapper.get('[data-blocked-servers]').setValue('docs')
    await wrapper.findAll('button').find(b => b.text() === 'Save MCP policy').trigger('click')
    await flushPromises()
    expect(apiMocks.api.updateMcpPolicy).toHaveBeenCalledWith('s1', {
      blockedServers: ['docs'], blockedTools: ['mcp__docs__write']
    })
  })

  it('shows empty policy fields when the session has no policy', async () => {
    apiMocks.api.listSessionShares.mockResolvedValue({ users: [], links: [], mcpPolicy: null })
    const wrapper = mount(ShareSessionDialog, { props: { session } })
    await flushPromises()

    expect(wrapper.get('[data-blocked-servers]').element.value).toBe('')
    expect(wrapper.get('[data-blocked-tools]').element.value).toBe('')
  })

  it('shows the one-time url the backend returns for a new link, absolute or not', async () => {
    apiMocks.api.listSessionShares.mockResolvedValue({ users: [], links: [], mcpPolicy: null })
    apiMocks.api.createShareLink.mockResolvedValue({ link: { id: 'l1', role: 'Viewer' }, url: 'https://hub.example.com/shared/tok' })
    const wrapper = mount(ShareSessionDialog, { props: { session } })
    await flushPromises()

    await wrapper.get('[data-create-link]').trigger('click')
    await flushPromises()

    expect(wrapper.get('.one-time code').text()).toBe('https://hub.example.com/shared/tok')
  })
})

describe('ShareSessionDialog without a license', () => {
  const license402 = () => Object.assign(
    new Error('402 {"error":"An active enterprise license is required."}'),
    { status: 402, code: 'license_required' })

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.api.createShareUser.mockResolvedValue({})
  })

  it('replaces the form with the license gate when the overview answers 402', async () => {
    // This is the raw `402 {"error":…}` text an owner saw on a Community instance.
    apiMocks.api.listSessionShares.mockRejectedValue(license402())
    const wrapper = mount(ShareSessionDialog, { props: { session } })
    await flushPromises()

    expect(wrapper.get('[data-license-gate]').text()).toContain('Sharing sessions with other users')
    expect(wrapper.text()).not.toContain('An active enterprise license is required')
    expect(wrapper.text()).not.toContain('402')
    expect(wrapper.find('[data-blocked-servers]').exists()).toBe(false)
    expect(wrapper.find('[data-create-link]').exists()).toBe(false)
  })

  it('keeps the form and adds the gate when a change is refused with 402', async () => {
    apiMocks.api.listSessionShares.mockResolvedValue({
      users: [{ recipient: 'bob', role: 'Viewer' }], links: [], mcpPolicy: null
    })
    apiMocks.api.createShareUser.mockRejectedValue(license402())
    const wrapper = mount(ShareSessionDialog, { props: { session } })
    await flushPromises()
    expect(wrapper.find('[data-license-gate]').exists()).toBe(false)

    await wrapper.get('input[aria-label="Recipient username, email or group"]').setValue('carol')
    await wrapper.findAll('button').find(b => b.text() === 'Add').trigger('click')
    await flushPromises()

    expect(wrapper.get('[data-license-gate]').exists()).toBe(true)
    expect(wrapper.text()).toContain('bob') // the existing shares stay visible
    expect(wrapper.find('[data-blocked-servers]').exists()).toBe(true)
    expect(wrapper.find('.err').exists()).toBe(false)
  })

  it('still shows other failures as the inline error line', async () => {
    apiMocks.api.listSessionShares.mockResolvedValue({ users: [], links: [], mcpPolicy: null })
    apiMocks.api.createShareUser.mockRejectedValue(Object.assign(new Error('400 {"error":"unknown recipient"}'), { status: 400 }))
    const wrapper = mount(ShareSessionDialog, { props: { session } })
    await flushPromises()

    await wrapper.get('input[aria-label="Recipient username, email or group"]').setValue('nobody')
    await wrapper.findAll('button').find(b => b.text() === 'Add').trigger('click')
    await flushPromises()

    expect(wrapper.get('.err').text()).toContain('unknown recipient')
    expect(wrapper.find('[data-license-gate]').exists()).toBe(false)
  })
})

/// Before a session is handed to someone, the owner sees which git identity it pushes with and can
/// move it to a group or project token (issue #132).
describe('ShareSessionDialog git identity', () => {
  const tokens = [
    { id: 'p', kind: 'gitlab', host: 'gitlab.example.com', label: 'personal', isDefault: true },
    { id: 'g', kind: 'gitlab', host: 'gitlab.example.com', label: 'group: platform', isDefault: false }
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.api.listSessionShares.mockResolvedValue({ users: [], links: [], mcpPolicy: null })
    apiMocks.api.getCredentialStatus.mockResolvedValue({ gitPats: tokens })
  })

  it('says which token the session pushes with and switches it in place', async () => {
    apiMocks.api.switchSessionGitPats.mockResolvedValue({ session: { id: 's1', gitPatIds: ['g'] }, appliedNow: true })
    const wrapper = mount(ShareSessionDialog, { props: { session: { ...session, gitPatIds: null } } })
    await flushPromises()

    expect(wrapper.get('[data-share-git-in-use]').text()).toBe('Pushes as personal on gitlab.example.com')
    expect(wrapper.get('[data-share-git-apply]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-share-git-host="gitlab.example.com"]').setValue('g')
    await wrapper.get('[data-share-git-apply]').trigger('click')
    await flushPromises()

    expect(apiMocks.api.switchSessionGitPats).toHaveBeenCalledWith('s1', ['g'])
    expect(wrapper.get('[data-share-git-in-use]').text()).toBe('Pushes as group: platform on gitlab.example.com')
    expect(wrapper.get('[data-share-git-note]').text()).toContain('next push already uses it')
  })

  it('says "at the next start" when the pod could not take it, and hides itself without tokens', async () => {
    apiMocks.api.switchSessionGitPats.mockResolvedValue({ session: { id: 's1', gitPatIds: [] }, appliedNow: false })
    const wrapper = mount(ShareSessionDialog, { props: { session: { ...session, gitPatIds: ['p'] } } })
    await flushPromises()
    await wrapper.get('[data-share-git-host="gitlab.example.com"]').setValue('')
    await wrapper.get('[data-share-git-apply]').trigger('click')
    await flushPromises()
    expect(apiMocks.api.switchSessionGitPats).toHaveBeenCalledWith('s1', [])
    expect(wrapper.find('[data-share-git-none]').exists()).toBe(true)
    expect(wrapper.get('[data-share-git-note]').text()).toContain('next start')

    apiMocks.api.getCredentialStatus.mockResolvedValue({})
    const none = mount(ShareSessionDialog, { props: { session } })
    await flushPromises()
    expect(none.find('[data-share-git]').exists()).toBe(false)
  })
})

describe('recipient picker', () => {
  async function typed(text) {
    vi.clearAllMocks()
    vi.useFakeTimers()
    apiMocks.api.listSessionShares.mockResolvedValue({ users: [], links: [], mcpPolicy: null })
    apiMocks.api.findShareRecipients.mockResolvedValue([
      { username: 'bob', displayName: 'Bob Example' }, { username: 'bobby', displayName: 'Bobby Tables' }])
    apiMocks.api.createShareUser.mockResolvedValue({})
    const wrapper = mount(ShareSessionDialog, { props: { session }, attachTo: document.body })
    await flushPromises()
    expect(apiMocks.api.findShareRecipients).not.toHaveBeenCalled()
    const input = wrapper.get('[aria-label="Recipient username, email or group"]')
    await input.trigger('focus')
    await input.setValue(text)
    await vi.advanceTimersByTimeAsync(250)
    await flushPromises()
    return { wrapper, input }
  }
  const options = wrapper => wrapper.findAll('[aria-label="Matching recipients"] [role=option]')
  const listbox = wrapper => wrapper.get('[role=listbox]')

  it('says before sharing how a typed address found the person', async () => {
    const { wrapper } = await typed('bob')
    apiMocks.api.findShareRecipients.mockResolvedValue([
      { username: 'bob', displayName: 'Bob Example', foundBy: 'address' }, { username: 'bobby', displayName: 'bob@example.com', foundBy: 'name' }])
    await wrapper.get('[aria-label="Recipient username, email or group"]').setValue('bob@example.com')
    await vi.advanceTimersByTimeAsync(250)
    await flushPromises()
    await options(wrapper)[0].trigger('click')
    expect(wrapper.get('[data-recipient-chosen] [data-recipient-found-by]').text()).toBe('Found by email address. Check the name.')
    await wrapper.get('[aria-label="Recipient username, email or group"]').setValue('bob@example.co')
    await vi.advanceTimersByTimeAsync(250)
    await flushPromises()
    await options(wrapper)[1].trigger('click')
    expect(wrapper.get('[data-recipient-found-by]').text()).toContain('not by this email address')
    wrapper.unmount()
  })

  // #470: the owner typed the full username, so writing it into the input changed nothing.
  it('selects a clicked suggestion visibly, closes the list and shares only on Add', async () => {
    const { wrapper, input } = await typed('bob')
    expect(apiMocks.api.findShareRecipients).toHaveBeenCalledTimes(1)
    expect(input.attributes('role')).toBe('combobox')
    expect(input.attributes('aria-expanded')).toBe('true')
    expect(options(wrapper).map(option => option.text())).toEqual(['Bob ExampleUsername: bob', 'Bobby TablesUsername: bobby'])

    await options(wrapper)[0].trigger('mousedown')
    await options(wrapper)[0].trigger('click')
    expect(input.element.value).toBe('Bob Example (bob)')
    expect(input.attributes('data-recipient-selected')).toBe('bob')
    expect(input.attributes('aria-expanded')).toBe('false')
    expect(listbox(wrapper).isVisible()).toBe(false)
    expect(wrapper.get('[data-recipient-chosen]').text()).toContain('Bob Example (Username: bob)')
    await vi.advanceTimersByTimeAsync(500)
    expect(apiMocks.api.findShareRecipients).toHaveBeenCalledTimes(1)
    expect(apiMocks.api.createShareUser).not.toHaveBeenCalled()

    await wrapper.get('[aria-label="Role for this person or group"]').setValue('Collaborator')
    await wrapper.findAll('button').find(button => button.text() === 'Add').trigger('click')
    await flushPromises()
    expect(apiMocks.api.createShareUser).toHaveBeenCalledWith('s1', { recipient: 'bob', role: 'Collaborator' })
    expect(input.element.value).toBe('')
    expect(wrapper.find('[data-recipient-chosen]').exists()).toBe(false)
  })

  it('moves with the arrow keys, selects with Enter and shares with a second Enter', async () => {
    const { wrapper, input } = await typed('Bob')
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(input.attributes('aria-activedescendant')).toBe(options(wrapper)[0].attributes('id'))
    expect(options(wrapper)[0].attributes('aria-selected')).toBe('true')
    await input.trigger('keydown', { key: 'ArrowDown' })
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(options(wrapper)[0].attributes('aria-selected')).toBe('true')
    await input.trigger('keydown', { key: 'ArrowUp' })
    expect(options(wrapper)[1].attributes('aria-selected')).toBe('true')
    await input.trigger('keydown', { key: 'Enter' })
    expect(input.element.value).toBe('Bobby Tables (bobby)')
    expect(listbox(wrapper).isVisible()).toBe(false)
    expect(apiMocks.api.createShareUser).not.toHaveBeenCalled()
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(apiMocks.api.createShareUser).toHaveBeenCalledWith('s1', { recipient: 'bobby', role: 'Viewer' })
  })

  it('closes the list on Escape, and typing again drops the selection', async () => {
    const { wrapper, input } = await typed('bo')
    expect(listbox(wrapper).isVisible()).toBe(true)
    await input.trigger('keydown', { key: 'Escape' })
    expect(listbox(wrapper).isVisible()).toBe(false)
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(listbox(wrapper).isVisible()).toBe(true)
    await input.trigger('keydown', { key: 'Enter' })
    expect(input.attributes('data-recipient-selected')).toBe('bob')
    await input.setValue('Bob Example (bo')
    expect(input.attributes('data-recipient-selected')).toBeUndefined()
    expect(input.element.value).toBe('Bob Example (bo')
  })

  it('still shares an exact username typed without a suggestion', async () => {
    const { input } = await typed('carol@example.com')
    apiMocks.api.findShareRecipients.mockResolvedValue([])
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(apiMocks.api.createShareUser).toHaveBeenCalledWith('s1', { recipient: 'carol@example.com', role: 'Viewer' })
  })
})

// #630: one picker offers people and the owner's own groups; a group grant names exactly one group.
describe('group shares', () => {
  async function open(overview = { users: [], links: [], mcpPolicy: null }) {
    vi.clearAllMocks()
    vi.useFakeTimers()
    apiMocks.api.listSessionShares.mockResolvedValue(overview)
    // The backend filters by the name without its source (#754); the stand-in does the same.
    apiMocks.api.listShareGroups.mockImplementation(async (id, query = '') =>
      ['ops', 'agenthub:ops', 'release'].filter(group => group.replace(/^agenthub:/, '').includes(query.toLowerCase())))
    apiMocks.api.findShareRecipients.mockResolvedValue([{ username: 'ops', displayName: 'Ops Bot' }])
    apiMocks.api.upsertShareGroup.mockResolvedValue({})
    apiMocks.api.deleteShareGroup.mockResolvedValue(undefined)
    apiMocks.api.createShareUser.mockResolvedValue({})
    const wrapper = mount(ShareSessionDialog, { props: { session }, attachTo: document.body })
    await flushPromises()
    return { wrapper, input: wrapper.get('[aria-label="Recipient username, email or group"]') }
  }
  const options = wrapper => wrapper.findAll('[aria-label="Matching recipients"] [role=option]')

  it('offers both kinds of group, labelled by source, before anything is typed', async () => {
    const { wrapper, input } = await open()
    expect(apiMocks.api.listShareGroups).toHaveBeenCalledWith('s1', '')
    await input.trigger('focus')
    expect(options(wrapper).map(option => option.text())).toEqual(
      ['ops · identity providerGroup', 'ops · AgentHubGroup', 'release · identity providerGroup'])
    expect(apiMocks.api.findShareRecipients).not.toHaveBeenCalled()
  })

  it('shares with exactly the picked group, and keeps a person of the same name a person', async () => {
    const { wrapper, input } = await open()
    await input.trigger('focus')
    await input.setValue('ops')
    await vi.advanceTimersByTimeAsync(250)
    await flushPromises()
    expect(apiMocks.api.listShareGroups).toHaveBeenLastCalledWith('s1', 'ops')
    // The person "ops" and both groups called "ops" are three separate suggestions.
    expect(options(wrapper).map(option => option.text())).toEqual(
      ['Ops BotUsername: ops', 'ops · identity providerGroup', 'ops · AgentHubGroup'])

    await options(wrapper)[2].trigger('click')
    expect(wrapper.get('[data-recipient-chosen]').text()).toContain('Selected group ops · AgentHub')
    await wrapper.get('[data-person-role]').setValue('Collaborator')
    await wrapper.findAll('button').find(button => button.text() === 'Add').trigger('click')
    await flushPromises()
    expect(apiMocks.api.upsertShareGroup).toHaveBeenCalledWith('s1', { group: 'agenthub:ops', role: 'Collaborator' })
    expect(apiMocks.api.createShareUser).not.toHaveBeenCalled()

    // Typed text without a pick is a username, even when a group has that name.
    await input.setValue('release')
    await wrapper.findAll('button').find(button => button.text() === 'Add').trigger('click')
    await flushPromises()
    expect(apiMocks.api.createShareUser).toHaveBeenCalledWith('s1', { recipient: 'release', role: 'Collaborator' })
    expect(apiMocks.api.upsertShareGroup).toHaveBeenCalledTimes(1)
  })

  it('offers groups the owner is not in, as the backend answers them, and drops a late answer for older text (#754)', async () => {
    const { wrapper, input } = await open()
    let answerOld
    apiMocks.api.listShareGroups.mockImplementation((id, query) => query === 'fi'
      ? new Promise(resolve => { answerOld = resolve })
      : Promise.resolve(['agenthub:finance']))
    await input.trigger('focus')
    await input.setValue('fi')
    await vi.advanceTimersByTimeAsync(250)
    await input.setValue('fin')
    await vi.advanceTimersByTimeAsync(250)
    await flushPromises()
    answerOld(['finance-old'])
    await flushPromises()
    expect(options(wrapper).map(option => option.text()).filter(text => text.endsWith('Group')))
      .toEqual(['finance · AgentHubGroup'])
    await options(wrapper).find(option => option.text().startsWith('finance')).trigger('click')
    await wrapper.findAll('button').find(button => button.text() === 'Add').trigger('click')
    await flushPromises()
    expect(apiMocks.api.upsertShareGroup).toHaveBeenCalledWith('s1', { group: 'agenthub:finance', role: 'Viewer' })
  })

  it('lists group shares with their source and lets the owner change or remove them', async () => {
    const { wrapper } = await open({ users: [], links: [], mcpPolicy: null,
      groups: [{ group: 'agenthub:ops', role: 'Viewer' }, { group: 'ops', role: 'Collaborator' }] })
    expect(wrapper.get('[data-share-group="agenthub:ops"]').text()).toContain('ops · group · AgentHub')
    expect(wrapper.get('[data-share-group="ops"]').text()).toContain('ops · group · identity provider')

    await wrapper.get('[data-share-group-role="agenthub:ops"]').setValue('Collaborator')
    await flushPromises()
    expect(apiMocks.api.upsertShareGroup).toHaveBeenCalledWith('s1', { group: 'agenthub:ops', role: 'Collaborator' })
    await wrapper.get('[data-share-group-role="ops"]').setValue('Remove')
    await flushPromises()
    expect(apiMocks.api.deleteShareGroup).toHaveBeenCalledWith('s1', 'ops')
  })
})
