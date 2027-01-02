// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import McpServersPane from './McpServersPane.vue'
import { ref } from 'vue'
import SkillsPane from './SkillsPane.vue'

const mocks = vi.hoisted(() => ({
  api: {
    mcpServers: vi.fn(),
    createMcpServer: vi.fn(),
    createMcpServerFromApi: vi.fn(),
    updateMcpServer: vi.fn(),
    deleteMcpServer: vi.fn(),
    adminMcpServers: vi.fn(),
    createAdminMcpServer: vi.fn(),
    updateAdminMcpServer: vi.fn(),
    deleteAdminMcpServer: vi.fn(),
    libraryShares: vi.fn(),
    setLibraryShares: vi.fn(),
    eeListGroups: vi.fn(),
    adminOverview: vi.fn(),
    skills: vi.fn(),
    createSkill: vi.fn(),
    updateSkill: vi.fn(),
    deleteSkill: vi.fn(),
    librarySettings: vi.fn(),
    libraryUsers: vi.fn(),
    listProjects: vi.fn(),
    searchSkills: vi.fn(),
    skillVersions: vi.fn(),
    skillVersion: vi.fn(),
    restoreSkillVersion: vi.fn(),
    skill: vi.fn()
  }
}))
vi.mock('../api.js', () => ({ api: mocks.api }))

const err402 = () => Object.assign(new Error('402 license required'), { status: 402 })

const servers = [
  {
    id: 'm1', name: 'docs-search', description: 'Company docs', owner: 'me',
    kind: 'raw', mine: true, hasSecret: false,
    configJson: '{"type":"http","url":"https://docs.example/sse"}'
  },
  {
    id: 'm2', name: 'ticket-api', description: '', owner: 'alice',
    kind: 'api', mine: false, hasSecret: false, configJson: null
  },
  {
    id: 'm3', name: 'petstore', description: 'Pets', owner: 'me',
    kind: 'api', mine: true, hasSecret: true,
    configJson: '{"specType":"openapi","specUrl":"https://pet.example/openapi.json"}'
  }
]

const orgServers = [
  {
    id: 'o1', name: 'org-docs', description: 'Shared docs', owner: '__org__',
    kind: 'raw', mine: true, hasSecret: false,
    configJson: '{"type":"http","url":"https://docs.example/sse"}'
  }
]

describe('McpServersPane', () => {
  it('says at the field what a name may be, and warns when two become the same', async () => {
    mocks.api.mcpServers.mockResolvedValue([...servers,
      { ...servers[0], id: 'old', name: 'c/slash' }, { ...servers[1], id: 'twin', name: 'docs_example' }])
    mocks.api.updateMcpServer.mockResolvedValue({})
    const wrapper = mount(McpServersPane)
    await flushPromises()
    await wrapper.get('[data-mcp-add]').trigger('click')
    const name = wrapper.get('[data-mcp-name]')
    await name.setValue('new/server')
    expect(wrapper.get('[data-mcp-name-problem]').text()).toContain('Use only letters')
    expect(name.attributes('aria-invalid')).toBe('true')
    await wrapper.get('[data-mcp-url]').setValue('https://a.example/mcp')
    await wrapper.get('[data-mcp-form]').trigger('submit')
    await flushPromises()
    expect(mocks.api.createMcpServer).not.toHaveBeenCalled()
    await name.setValue('docs.example')
    expect(wrapper.find('[data-mcp-name-problem]').exists()).toBe(false)
    expect(wrapper.get('[data-mcp-name-twin]').text()).toContain('docs_example')

    // A name from before this rule: editing anything else still works.
    await wrapper.findAll('[data-mcp-row]').find(row => row.text().includes('c/slash')).get('[data-mcp-edit]').trigger('click')
    expect(wrapper.find('[data-mcp-name-problem]').exists()).toBe(false)
    await wrapper.get('[data-mcp-desc]').setValue('changed')
    await wrapper.get('[data-mcp-form]').trigger('submit')
    await flushPromises()
    expect(mocks.api.updateMcpServer).toHaveBeenCalledWith('old', expect.objectContaining({ name: 'c/slash', description: 'changed' }))
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.mcpServers.mockResolvedValue(servers)
    mocks.api.adminMcpServers.mockResolvedValue(orgServers)
    mocks.api.createMcpServer.mockResolvedValue({ id: 'new' })
    mocks.api.createMcpServerFromApi.mockResolvedValue({ id: 'new-api' })
    mocks.api.createAdminMcpServer.mockResolvedValue({ id: 'new-org' })
    mocks.api.eeListGroups.mockResolvedValue([{ name: 'devs', role: 'user', memberCount: 2 }])
    mocks.api.libraryShares.mockResolvedValue({ all: false, users: [], groups: [] })
    mocks.api.setLibraryShares.mockResolvedValue({ all: true, users: [], groups: [] })
    mocks.api.adminOverview.mockResolvedValue({
      users: [
        { owner: 'bob', displayName: 'Bob B', email: 'bob@example.dev' },
        { owner: 'carol', displayName: 'Carol C', email: 'carol@example.dev' }
      ]
    })
  })

  it.each(['personal', 'org'])('warns in sharing and editing in %s mode without changing saves', async mode => {
    const configJson = JSON.stringify({ type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'literal-demo' } })
    const item = { ...servers[0], configJson }
    mocks.api.mcpServers.mockResolvedValue([item])
    mocks.api.adminMcpServers.mockResolvedValue([item])
    const wrapper = mount(McpServersPane, { props: { mode, isAdmin: true } })
    await flushPromises()
    expect(wrapper.find('[data-mcp-literal-warning]').exists()).toBe(false)
    await wrapper.get('[data-mcp-share-toggle]').trigger('click')
    await flushPromises()
    const warning = wrapper.get('[data-mcp-literal-warning]').text()
    expect(warning).toContain('their agents can read')
    expect(warning).toContain('API entry or a secret reference')
    expect(warning).not.toContain('literal-demo')
    await wrapper.get('[data-share-save]').trigger('click')
    await flushPromises()
    expect(mocks.api.setLibraryShares).toHaveBeenCalled()
    await wrapper.get('[data-mcp-share-toggle]').trigger('click')
    await wrapper.get('[data-mcp-edit]').trigger('click')
    // The form says it at the values; the JSON has no such place.
    expect(wrapper.get('[data-mcp-stored]').text()).toContain('agents of people you share it with')
    await wrapper.get('[data-mcp-tab=json]').trigger('click')
    expect(wrapper.get('[data-mcp-literal-warning]').text()).toBe(warning)
    await wrapper.get('[data-mcp-config]').setValue(JSON.stringify({ env: { TOKEN: '${TOKEN}' } }))
    expect(wrapper.find('[data-mcp-literal-warning]').exists()).toBe(false)
    await wrapper.get('[data-mcp-config]').setValue(configJson)
    await wrapper.get('[data-mcp-form]').trigger('submit')
    await flushPromises()
    const update = mode === 'org' ? mocks.api.updateAdminMcpServer : mocks.api.updateMcpServer
    expect(update).toHaveBeenCalledWith(item.id, expect.objectContaining({ configJson }))
    wrapper.unmount()
  })

  it('warns while creating raw entries, but not API entries', async () => {
    const wrapper = mount(McpServersPane)
    await flushPromises()
    await wrapper.get('[data-mcp-add]').trigger('click')
    expect(wrapper.find('[data-mcp-literal-warning]').exists()).toBe(false)
    await wrapper.get('[data-mcp-tab=json]').trigger('click')
    await wrapper.get('[data-mcp-config]').setValue('{"env":{"TOKEN":"demo"}}')
    expect(wrapper.find('[data-mcp-literal-warning]').exists()).toBe(true)
    await wrapper.get('[data-mcp-tab=api]').trigger('click')
    expect(wrapper.find('[data-mcp-literal-warning]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('lists own entries as editable and shared entries read-only with owner pill', async () => {
    const wrapper = mount(McpServersPane, { props: { isAdmin: false } })
    await flushPromises()
    const rows = wrapper.findAll('[data-mcp-row]')
    expect(rows).toHaveLength(3)
    const own = rows.find(r => r.text().includes('docs-search'))
    const shared = rows.find(r => r.text().includes('ticket-api'))
    expect(own.find('[data-mcp-edit]').exists()).toBe(true)
    expect(own.find('[data-mcp-delete]').exists()).toBe(true)
    expect(own.find('[data-mcp-shared]').exists()).toBe(false)
    expect(shared.find('[data-mcp-edit]').exists()).toBe(false)
    expect(shared.find('[data-mcp-delete]').exists()).toBe(false)
    expect(shared.get('[data-mcp-shared]').text()).toContain('alice')
  })

  it('shows kind badge and hasSecret indicator on list rows', async () => {
    const wrapper = mount(McpServersPane, { props: { isAdmin: false } })
    await flushPromises()
    const raw = wrapper.findAll('[data-mcp-row]').find(r => r.text().includes('docs-search'))
    const api = wrapper.findAll('[data-mcp-row]').find(r => r.text().includes('petstore'))
    expect(raw.get('[data-mcp-kind]').text()).toMatch(/raw/i)
    expect(api.get('[data-mcp-kind]').text()).toMatch(/api/i)
    expect(raw.find('[data-mcp-has-secret]').exists()).toBe(false)
    expect(api.get('[data-mcp-has-secret]').text()).toMatch(/secret/i)
  })

  it('creates a raw server through the Raw tab', async () => {
    const wrapper = mount(McpServersPane, { props: { isAdmin: false } })
    await flushPromises()
    await wrapper.get('[data-mcp-add]').trigger('click')
    await wrapper.get('[data-mcp-tab=json]').trigger('click')
    await wrapper.get('[data-mcp-name]').setValue('my-server')
    await wrapper.get('[data-mcp-desc]').setValue('Test')
    await wrapper.get('[data-mcp-config]').setValue('{"type":"http","url":"https://x/sse"}')
    await wrapper.get('[data-mcp-form]').trigger('submit')
    await flushPromises()
    expect(mocks.api.createMcpServer).toHaveBeenCalledWith({
      name: 'my-server',
      description: 'Test',
      kind: 'raw',
      configJson: '{"type":"http","url":"https://x/sse"}'
    })
    expect(mocks.api.createMcpServerFromApi).not.toHaveBeenCalled()
    expect(wrapper.find('[data-mcp-form]').exists()).toBe(false)
  })

  it('creates an api server through the From API tab', async () => {
    const wrapper = mount(McpServersPane, { props: { isAdmin: false } })
    await flushPromises()
    await wrapper.get('[data-mcp-add]').trigger('click')
    await wrapper.get('[data-mcp-tab=api]').trigger('click')
    await wrapper.get('[data-mcp-name]').setValue('petstore')
    await wrapper.get('[data-mcp-desc]').setValue('Pets')
    await wrapper.get('[data-mcp-spec-url]').setValue('https://api.example.test/openapi.json')
    await wrapper.get('[data-mcp-spec-type]').setValue('openapi')
    await wrapper.get('[data-mcp-base-url]').setValue('https://api.example.test')
    await wrapper.get('[data-mcp-secret]').setValue('tok-123')
    await wrapper.get('[data-mcp-form]').trigger('submit')
    await flushPromises()
    expect(mocks.api.createMcpServerFromApi).toHaveBeenCalledWith({
      name: 'petstore',
      description: 'Pets',
      specUrl: 'https://api.example.test/openapi.json',
      specType: 'openapi',
      baseUrl: 'https://api.example.test',
      secret: 'tok-123',
      save: true
    })
    expect(mocks.api.createMcpServer).not.toHaveBeenCalled()
    expect(wrapper.find('[data-mcp-form]').exists()).toBe(false)
  })

  it('shows an inline error for invalid JSON and does not call the API', async () => {
    const wrapper = mount(McpServersPane, { props: { isAdmin: false } })
    await flushPromises()
    await wrapper.get('[data-mcp-add]').trigger('click')
    await wrapper.get('[data-mcp-tab=json]').trigger('click')
    await wrapper.get('[data-mcp-name]').setValue('broken')
    await wrapper.get('[data-mcp-config]').setValue('{not json')
    await wrapper.get('[data-mcp-form]').trigger('submit')
    expect(wrapper.get('[data-mcp-form-error]').text()).toContain('not valid JSON')
    expect(mocks.api.createMcpServer).not.toHaveBeenCalled()
  })

  it('rejects configs that are not a single JSON object', async () => {
    const wrapper = mount(McpServersPane, { props: { isAdmin: false } })
    await flushPromises()
    await wrapper.get('[data-mcp-add]').trigger('click')
    await wrapper.get('[data-mcp-tab=json]').trigger('click')
    await wrapper.get('[data-mcp-name]').setValue('array')
    await wrapper.get('[data-mcp-config]').setValue('[1,2]')
    await wrapper.get('[data-mcp-form]').trigger('submit')
    expect(wrapper.get('[data-mcp-form-error]').text()).toContain('single JSON object')
    expect(mocks.api.createMcpServer).not.toHaveBeenCalled()
  })

  it('requires a spec URL on the From API tab', async () => {
    const wrapper = mount(McpServersPane, { props: { isAdmin: false } })
    await flushPromises()
    await wrapper.get('[data-mcp-add]').trigger('click')
    await wrapper.get('[data-mcp-tab=api]').trigger('click')
    await wrapper.get('[data-mcp-name]').setValue('missing-url')
    await wrapper.get('[data-mcp-form]').trigger('submit')
    expect(wrapper.get('[data-mcp-form-error]').text()).toMatch(/spec/i)
    expect(mocks.api.createMcpServerFromApi).not.toHaveBeenCalled()
  })

  it('shows sharing controls on own items and saves all/users/groups', async () => {
    const wrapper = mount(McpServersPane, { props: { isAdmin: false, mode: 'personal' } })
    await flushPromises()
    // Own items only (docs-search + petstore); shared ticket-api has no toggle.
    expect(wrapper.findAll('[data-mcp-share-toggle]')).toHaveLength(2)
    const own = wrapper.findAll('[data-mcp-row]').find(r => r.text().includes('docs-search'))
    await own.get('[data-mcp-share-toggle]').trigger('click')
    await flushPromises()
    const controls = wrapper.get('[data-mcp-share-controls]')
    expect(mocks.api.libraryShares).toHaveBeenCalledWith('mcp-servers', 'm1')
    expect(mocks.api.eeListGroups).toHaveBeenCalled()
    await controls.get('[data-share-all]').setValue(true)
    const userInput = controls.get('[data-share-users] input')
    await userInput.setValue('bob')
    await controls.get('[data-user-suggestion]').trigger('click')
    await userInput.setValue('carol')
    await controls.get('[data-user-suggestion]').trigger('click')
    await controls.get('[data-share-group]').setValue(true)
    await controls.get('[data-share-save]').trigger('click')
    await flushPromises()
    expect(mocks.api.setLibraryShares).toHaveBeenCalledWith('mcp-servers', 'm1', {
      all: true, users: ['bob', 'carol'], groups: ['devs']
    })
  })

  it('falls back to a plain user input when the user list is unavailable', async () => {
    mocks.api.adminOverview.mockRejectedValue(new Error('403 admin only'))
    const wrapper = mount(McpServersPane, { props: { isAdmin: true } })
    await flushPromises()
    const own = wrapper.findAll('[data-mcp-row]').find(r => r.text().includes('docs-search'))
    await own.get('[data-mcp-share-toggle]').trigger('click')
    await flushPromises()
    const controls = wrapper.get('[data-mcp-share-controls]')
    await controls.get('[data-share-users-fallback]').setValue('bob, carol')
    await controls.get('[data-share-save]').trigger('click')
    await flushPromises()
    expect(mocks.api.setLibraryShares).toHaveBeenCalledWith('mcp-servers', 'm1', {
      all: false, users: ['bob', 'carol'], groups: []
    })
  })

  it('hides sharing controls on shared (not mine) personal rows', async () => {
    const wrapper = mount(McpServersPane, { props: { isAdmin: false } })
    await flushPromises()
    const shared = wrapper.findAll('[data-mcp-row]').find(r => r.text().includes('ticket-api'))
    expect(shared.find('[data-mcp-share-toggle]').exists()).toBe(false)
    expect(shared.find('[data-mcp-share-controls]').exists()).toBe(false)
  })

  it('shows the license gate instead of controls when sharing answers 402', async () => {
    mocks.api.libraryShares.mockRejectedValue(err402())
    mocks.api.eeListGroups.mockRejectedValue(err402())
    const wrapper = mount(McpServersPane, { props: { isAdmin: true } })
    await flushPromises()
    const own = wrapper.findAll('[data-mcp-row]').find(r => r.text().includes('docs-search'))
    await own.get('[data-mcp-share-toggle]').trigger('click')
    await flushPromises()
    const locked = wrapper.get('[data-share-locked]')
    expect(locked.attributes('data-license-gate')).toBeDefined()
    expect(locked.text()).toContain('Sharing library entries')
    expect(wrapper.find('[data-share-save]').exists()).toBe(false)
  })

  it('raises the gate when saving a share is refused with 402', async () => {
    mocks.api.setLibraryShares.mockRejectedValue(err402())
    const wrapper = mount(McpServersPane, { props: { isAdmin: true } })
    await flushPromises()
    const own = wrapper.findAll('[data-mcp-row]').find(r => r.text().includes('docs-search'))
    await own.get('[data-mcp-share-toggle]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-share-save]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-share-locked]').attributes('data-license-gate')).toBeDefined()
    expect(wrapper.find('[data-share-error]').exists()).toBe(false)
  })
})

describe('McpServersPane org mode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.adminMcpServers.mockResolvedValue(orgServers)
    mocks.api.createAdminMcpServer.mockResolvedValue({ id: 'new-org' })
    mocks.api.eeListGroups.mockResolvedValue([])
    mocks.api.libraryShares.mockResolvedValue({ all: false, users: [], groups: [] })
    mocks.api.setLibraryShares.mockResolvedValue({ all: true, users: [], groups: [] })
    mocks.api.adminOverview.mockResolvedValue({ users: [] })
  })

  it('loads and creates through the admin org MCP APIs', async () => {
    const wrapper = mount(McpServersPane, { props: { isAdmin: true, mode: 'org' } })
    await flushPromises()
    expect(mocks.api.adminMcpServers).toHaveBeenCalled()
    expect(mocks.api.mcpServers).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Org MCP catalog')
    expect(wrapper.findAll('[data-mcp-row]')).toHaveLength(1)

    await wrapper.get('[data-mcp-add]').trigger('click')
    await wrapper.get('[data-mcp-tab=json]').trigger('click')
    await wrapper.get('[data-mcp-name]').setValue('org-raw')
    await wrapper.get('[data-mcp-desc]').setValue('Org entry')
    await wrapper.get('[data-mcp-config]').setValue('{"type":"http","url":"https://org/sse"}')
    await wrapper.get('[data-mcp-form]').trigger('submit')
    await flushPromises()
    expect(mocks.api.createAdminMcpServer).toHaveBeenCalledWith({
      name: 'org-raw',
      description: 'Org entry',
      kind: 'raw',
      configJson: '{"type":"http","url":"https://org/sse"}'
    })
    expect(mocks.api.createMcpServer).not.toHaveBeenCalled()
  })

  it('creates an org api entry with configJson via admin create', async () => {
    const wrapper = mount(McpServersPane, { props: { isAdmin: true, mode: 'org' } })
    await flushPromises()
    await wrapper.get('[data-mcp-add]').trigger('click')
    await wrapper.get('[data-mcp-tab=api]').trigger('click')
    await wrapper.get('[data-mcp-name]').setValue('org-api')
    await wrapper.get('[data-mcp-spec-url]').setValue('https://api.example.test/openapi.json')
    await wrapper.get('[data-mcp-spec-type]').setValue('openapi')
    await wrapper.get('[data-mcp-secret]').setValue('tok-org')
    await wrapper.get('[data-mcp-form]').trigger('submit')
    await flushPromises()
    expect(mocks.api.createAdminMcpServer).toHaveBeenCalledWith({
      name: 'org-api',
      description: '',
      kind: 'api',
      configJson: JSON.stringify({
        specType: 'openapi',
        specUrl: 'https://api.example.test/openapi.json'
      }),
      secretJson: JSON.stringify({ token: 'tok-org' })
    })
    expect(mocks.api.createMcpServerFromApi).not.toHaveBeenCalled()
  })

  it('exposes sharing controls on org entries', async () => {
    const wrapper = mount(McpServersPane, { props: { isAdmin: true, mode: 'org' } })
    await flushPromises()
    expect(wrapper.findAll('[data-mcp-share-toggle]')).toHaveLength(1)
    await wrapper.get('[data-mcp-share-toggle]').trigger('click')
    await flushPromises()
    expect(mocks.api.libraryShares).toHaveBeenCalledWith('mcp-servers', 'o1')
    expect(wrapper.find('[data-mcp-share-controls]').exists()).toBe(true)
  })
})

const skills = [
  { id: 'k1', name: 'review-checklist', description: 'PR review steps', owner: 'me', mine: true, version: 2, projectId: null },
  { id: 'k2', name: 'deploy-notes', description: '', owner: 'alice', mine: false, version: 1, projectId: null }
]

describe('SkillsPane', () => {
  it('opens the form of the skill another page asked for, once', async () => {
    mocks.api.skills.mockResolvedValue([])
    mocks.api.skill.mockResolvedValue({ id: 'k1', name: 'checkout', description: '', content: '# text', files: [], version: 2 })
    const skillToEdit = ref('k1')
    const pane = () => mount(SkillsPane, { props: { isAdmin: false }, global: { provide: { skillToEdit } } })
    const first = pane()
    await flushPromises()
    expect(first.get('[data-skill-name]').element.value).toBe('checkout')
    expect(skillToEdit.value).toBe(null)
    first.unmount()
    const second = pane()
    await flushPromises()
    expect(second.find('[data-skill-form]').exists()).toBe(false)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.skills.mockResolvedValue(skills)
    mocks.api.librarySettings.mockResolvedValue({ userSkillPublishing: true })
    mocks.api.libraryShares.mockResolvedValue({ all: false, users: [], groups: [] })
    mocks.api.setLibraryShares.mockResolvedValue({ all: true, users: [], groups: [] })
    mocks.api.eeListGroups.mockResolvedValue([])
    mocks.api.libraryUsers.mockResolvedValue([])
    mocks.api.createSkill.mockResolvedValue({ id: 'new' })
    mocks.api.updateSkill.mockReset().mockResolvedValue({})
    mocks.api.listProjects.mockResolvedValue([{ id: 'p1', name: 'Webshop' }])
    mocks.api.searchSkills.mockResolvedValue([])
    mocks.api.skillVersions.mockResolvedValue([])
    mocks.api.skillVersion.mockResolvedValue({ content: '' })
    mocks.api.restoreSkillVersion.mockResolvedValue({})
  })

  it.each([
    [SkillsPane, '[data-skill-delete]', mocks.api.deleteSkill, 'k1'],
    [McpServersPane, '[data-mcp-delete]', mocks.api.deleteMcpServer, 'm1']
  ])('deletes only the confirmed item (#%#)', async (pane, selector, remove, id) => {
    mocks.api.mcpServers.mockResolvedValue(servers)
    const wrapper = mount(pane, { props: { isAdmin: false } })
    await flushPromises()
    await wrapper.get(selector).trigger('click')
    expect(remove).not.toHaveBeenCalled()
    await wrapper.get('dialog form').trigger('submit')
    expect(remove).toHaveBeenCalledWith(id)
    wrapper.unmount()
  })

  it('lists skills with shared rows read-only', async () => {
    const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
    await flushPromises()
    const rows = wrapper.findAll('[data-skill-row]')
    expect(rows).toHaveLength(2)
    const shared = rows.find(r => r.text().includes('deploy-notes'))
    expect(shared.find('[data-skill-edit]').exists()).toBe(false)
    expect(shared.get('[data-skill-shared]').text()).toContain('alice')
  })

  it('shows the publish toggle only on own skills when publishing is enabled', async () => {
    const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
    await flushPromises()
    const toggles = wrapper.findAll('[data-skill-publish]')
    expect(toggles).toHaveLength(1)
    expect(wrapper.findAll('[data-skill-row]').find(r => r.text().includes('review-checklist'))
      .find('[data-skill-publish]').exists()).toBe(true)
    await toggles[0].setValue(true)
    await flushPromises()
    expect(mocks.api.setLibraryShares).toHaveBeenCalledWith('skills', 'k1', { all: true, users: [], groups: [] })
  })

  it('hides the publish toggle when the admin disabled user publishing', async () => {
    mocks.api.librarySettings.mockResolvedValue({ userSkillPublishing: false })
    const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
    await flushPromises()
    expect(wrapper.find('[data-skill-publish]').exists()).toBe(false)
  })

  it('hides the publish toggle without a license (402)', async () => {
    mocks.api.librarySettings.mockRejectedValue(err402())
    const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
    await flushPromises()
    expect(wrapper.find('[data-skill-publish]').exists()).toBe(false)
    expect(wrapper.findAll('[data-skill-row]')).toHaveLength(2) // pane keeps working
    // No gate either: a user who cannot publish anyway is not nagged about a license.
    expect(wrapper.find('[data-license-gate]').exists()).toBe(false)
  })

  it('shows the license gate when publishing is refused with 402 after the toggle appeared', async () => {
    mocks.api.setLibraryShares.mockRejectedValue(err402())
    const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
    await flushPromises()
    const toggle = wrapper.get('[data-skill-publish]')
    await toggle.setValue(true)
    await flushPromises()
    expect(toggle.element.checked).toBe(false)
    expect(wrapper.get('[data-skill-publish-locked]').text()).toContain('Publishing skills to everyone')
    expect(wrapper.find('[data-skill-publish-error]').exists()).toBe(false)
  })

  it('keeps a 403 on publishing as a plain error line', async () => {
    mocks.api.setLibraryShares.mockRejectedValue(Object.assign(new Error('403 Forbidden'), { status: 403 }))
    const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
    await flushPromises()
    await wrapper.get('[data-skill-publish]').setValue(true)
    await flushPromises()
    expect(wrapper.get('[data-skill-publish-error]').text()).toContain('not allowed')
    expect(wrapper.find('[data-skill-publish-locked]').exists()).toBe(false)
  })

  it('hides the publish toggle for admins who use the sharing expander instead', async () => {
    const wrapper = mount(SkillsPane, { props: { isAdmin: true } })
    await flushPromises()
    expect(wrapper.find('[data-skill-publish]').exists()).toBe(false)
    expect(wrapper.findAll('[data-skill-share-toggle]')).toHaveLength(1)
  })

  it('creates a skill with a kebab-case name and template content', async () => {
    const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
    await flushPromises()
    await wrapper.get('[data-skill-add]').trigger('click')
    expect(wrapper.get('[data-skill-content]').element.value).toContain('---') // frontmatter template
    await wrapper.get('[data-skill-name]').setValue('my-skill')
    await wrapper.get('[data-skill-desc]').setValue('Test skill')
    await wrapper.get('[data-skill-content]').setValue('---\nname: my-skill\n---\nDo things.')
    await wrapper.get('[data-skill-save]').trigger('click')
    await flushPromises()
    expect(mocks.api.createSkill).toHaveBeenCalledWith({
      name: 'my-skill', description: 'Test skill', content: '---\nname: my-skill\n---\nDo things.',
      comment: '', projectId: null
    })
  })

  it('creates a project-scoped skill when a project is selected', async () => {
    const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
    await flushPromises()
    await wrapper.get('[data-skill-add]').trigger('click')
    await wrapper.get('[data-skill-name]').setValue('deploy-webshop')
    await wrapper.get('[data-skill-project]').setValue('p1')
    await wrapper.get('[data-skill-save]').trigger('click')
    await flushPromises()
    expect(mocks.api.createSkill).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'deploy-webshop', projectId: 'p1' }))
  })

  it('searches server-side and shows matching rows only', async () => {
    vi.useFakeTimers()
    try {
      mocks.api.searchSkills.mockResolvedValue([
        { id: 'k1', name: 'review-checklist', score: 0.8 }
      ])
      const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
      await flushPromises()
      await wrapper.get('[data-skill-search]').setValue('review')
      await vi.advanceTimersByTimeAsync(300)
      await flushPromises()
      expect(mocks.api.searchSkills).toHaveBeenCalledWith('review')
      const rows = wrapper.findAll('[data-skill-row]')
      expect(rows).toHaveLength(1)
      expect(rows[0].text()).toContain('review-checklist')

      // Clearing the query restores the full list without another request.
      await wrapper.get('[data-skill-search]').setValue('')
      await vi.advanceTimersByTimeAsync(300)
      await flushPromises()
      expect(wrapper.findAll('[data-skill-row]')).toHaveLength(2)
    } finally { vi.useRealTimers() }
  })

  it('shows the version history and restores an old version', async () => {
    mocks.api.skillVersions.mockResolvedValue([
      { version: 2, name: 'review-checklist', createdBy: 'me', comment: 'tightened', createdAt: '2026-08-01T10:00:00Z' },
      { version: 1, name: 'review-checklist', createdBy: 'me', comment: '', createdAt: '2026-07-01T10:00:00Z' }
    ])
    const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
    await flushPromises()
    const own = wrapper.findAll('[data-skill-row]').find(r => r.text().includes('review-checklist'))
    await own.get('[data-skill-history-toggle]').trigger('click')
    await flushPromises()
    const rows = wrapper.findAll('[data-skill-history-row]')
    expect(rows).toHaveLength(2)
    expect(rows[0].text()).toContain('tightened')

    // The head version offers no restore button, the old one does.
    expect(rows[0].find('[data-skill-version-restore]').exists()).toBe(false)
    await rows[1].get('[data-skill-version-restore]').trigger('click')
    await flushPromises()
    expect(mocks.api.restoreSkillVersion).toHaveBeenCalledWith('k1', 1)
  })

  describe('a skill that changed while its form was open (#1053)', () => {
    const file = (path, content = 'x') => ({ path, content })
    const opened = { id: 'k1', name: 'review-checklist', description: 'PR review steps', content: '# old', projectId: 'p1', version: 2, files: [file('a.sh'), file('b.sh'), file('c.sh')] }
    const newer = { ...opened, content: '# theirs', version: 3, files: [file('a.sh'), file('b.sh', 'y'), file('d.sh')] }
    const changed = () => Object.assign(new Error('changed'), { status: 409, code: 'skill_changed' })
    const missing = () => Object.assign(new Error('Not found'), { status: 404 })
    const edit = async attachTo => {
      mocks.api.skill.mockReset().mockResolvedValueOnce(opened).mockResolvedValue(newer)
      mocks.api.skillVersions.mockResolvedValue([{ version: 3, createdBy: 'session:s1', comment: 'shorter', createdAt: '2026-08-01T10:00:00Z' }])
      const wrapper = mount(SkillsPane, { props: { isAdmin: false }, attachTo })
      await flushPromises()
      await wrapper.findAll('[data-skill-row]').find(r => r.text().includes('review-checklist')).get('[data-skill-edit]').trigger('click')
      await flushPromises()
      await wrapper.get('[data-skill-content]').setValue('# mine')
      return wrapper
    }
    const save = async wrapper => { await wrapper.get('[data-skill-save]').trigger('click'); await flushPromises() }
    const text = wrapper => wrapper.get('[data-skill-content]').element.value

    it('shows the newer version next to the typed text, and saves on top of it only when asked', async () => {
      mocks.api.updateSkill.mockReset().mockRejectedValueOnce(changed()).mockResolvedValue({})
      const wrapper = await edit()
      await save(wrapper)
      expect(mocks.api.updateSkill.mock.calls[0][1]).toMatchObject({ content: '# mine', baseVersion: 2 })
      const notice = wrapper.get('[data-skill-conflict]').text()
      for (const part of ['Version 3', 'session:s1', 'shorter', 'Nothing was overwritten', 'd.sh was added', 'b.sh was changed', 'c.sh was removed', 'keep the files of version 3']) expect(notice).toContain(part)
      expect(notice).not.toContain('a.sh')
      expect([text(wrapper), wrapper.get('[data-skill-saved-content]').text()]).toEqual(['# mine', '# theirs'])
      expect(wrapper.get('[data-skill-save]').element.disabled).toBe(true)
      await wrapper.get('[data-skill-keep]').trigger('click')
      expect(mocks.api.updateSkill).toHaveBeenCalledTimes(1)
      expect(text(wrapper)).toBe('# mine')
      await save(wrapper)
      expect(mocks.api.updateSkill.mock.calls[1]).toEqual(['k1', { name: 'review-checklist', description: 'PR review steps', content: '# mine', comment: '', baseVersion: 3 }])
      expect(wrapper.find('[data-skill-form]').exists()).toBe(false)
    })
    it('takes the saved version over', async () => {
      mocks.api.updateSkill.mockReset().mockRejectedValueOnce(changed()).mockResolvedValue({})
      const wrapper = await edit()
      await save(wrapper)
      await wrapper.get('[data-skill-take]').trigger('click')
      expect(text(wrapper)).toBe('# theirs')
      expect(wrapper.get('[data-skill-files]').text()).toContain('d.sh')
      await save(wrapper)
      expect(mocks.api.updateSkill.mock.calls[1][1]).toMatchObject({ content: '# theirs', baseVersion: 3 })
    })
    it('asks again when there was one more save, and when the newer version cannot be loaded', async () => {
      mocks.api.updateSkill.mockReset().mockRejectedValue(changed())
      const wrapper = await edit()
      mocks.api.skill.mockReset().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(newer).mockResolvedValueOnce({ ...newer, version: 4 })
      await save(wrapper)
      expect(wrapper.get('[data-skill-form-error]').text()).toContain('offline')
      expect(wrapper.find('[data-skill-conflict]').exists()).toBe(false)
      await save(wrapper)
      expect(mocks.api.updateSkill.mock.calls[1][1].baseVersion).toBe(2)
      await wrapper.get('[data-skill-keep]').trigger('click')
      await save(wrapper)
      expect(wrapper.get('[data-skill-conflict]').text()).toContain('Version 4')
      expect(text(wrapper)).toBe('# mine')
    })
    it('keeps text, files and scope of a skill that is gone, also when it goes while the newer version is loaded', async () => {
      for (const refused of [missing(), changed()]) {
        mocks.api.updateSkill.mockReset().mockRejectedValue(refused)
        mocks.api.createSkill.mockClear()
        const wrapper = await edit()
        mocks.api.skill.mockReset().mockRejectedValue(missing())
        await save(wrapper)
        expect(wrapper.get('[data-skill-gone]').text()).toContain('Your text is still here')
        expect(wrapper.find('[data-skill-saved-content]').exists()).toBe(false)
        await wrapper.get('[data-skill-as-new]').trigger('click')
        expect(mocks.api.createSkill).not.toHaveBeenCalled()
        await save(wrapper)
        expect(mocks.api.createSkill).toHaveBeenCalledWith({ name: 'review-checklist', description: 'PR review steps', content: '# mine', comment: '', projectId: 'p1', files: opened.files })
      }
    })
    it('leaves another form alone when the answer comes late', async () => {
      let refuse
      mocks.api.updateSkill.mockReset().mockImplementation(() => new Promise((_, reject) => { refuse = reject }))
      const wrapper = await edit()
      await wrapper.get('[data-skill-save]').trigger('click')
      await wrapper.findAll('button').find(b => b.text() === 'Cancel').trigger('click')
      await wrapper.get('[data-skill-add]').trigger('click')
      refuse(changed()); await flushPromises()
      expect(wrapper.find('[data-skill-conflict]').exists()).toBe(false)
      expect(text(wrapper)).toContain('my-skill')
    })
    it('takes no more text while it saves, and only then', async () => {
      let answer
      mocks.api.updateSkill.mockReset().mockImplementation(() => new Promise(resolve => { answer = resolve }))
      const wrapper = await edit(), locked = () => ['name', 'desc', 'content', 'comment'].map(field => wrapper.get(`[data-skill-${field}]`).element.readOnly)
      expect(locked()).toEqual([false, false, false, false])
      await wrapper.get('[data-skill-save]').trigger('click')
      expect(locked()).toEqual([true, true, true, true])
      // Cancel still works, and the next form does not wait for the old answer.
      await wrapper.get('[data-skill-cancel]').trigger('click')
      await wrapper.get('[data-skill-add]').trigger('click')
      expect(wrapper.get('[data-skill-content]').element.readOnly).toBe(false)
      await wrapper.get('[data-skill-content]').setValue('# a new one')
      answer({}); await flushPromises()
      expect(text(wrapper)).toBe('# a new one')
      wrapper.unmount()
      mocks.api.updateSkill.mockReset().mockRejectedValue(new Error('offline'))
      const second = await edit()
      await save(second)
      expect([second.get('[data-skill-content]').element.readOnly, text(second)]).toEqual([false, '# mine'])
    })
    it('opens only the form that was asked for last', async () => {
      const answers = []
      mocks.api.skill.mockReset().mockImplementation(() => new Promise(resolve => answers.push(resolve)))
      const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
      await flushPromises()
      const openRow = () => wrapper.get('[data-skill-edit]').trigger('click')
      await openRow()
      await wrapper.get('[data-skill-add]').trigger('click')
      await wrapper.get('[data-skill-content]').setValue('# draft')
      answers[0](opened); await flushPromises()
      expect(text(wrapper)).toBe('# draft')
      await wrapper.get('[data-skill-cancel]').trigger('click')
      await openRow(); await openRow()
      answers[2](newer); await flushPromises(); answers[1](opened); await flushPromises()
      expect(text(wrapper)).toBe('# theirs')
      await openRow(); await wrapper.get('[data-skill-cancel]').trigger('click')
      answers[3](opened); await flushPromises()
      expect(wrapper.find('[data-skill-form]').exists()).toBe(false)
    })
    it('asks before another skill replaces typed text, and not without any', async () => {
      const wrapper = await edit(), question = () => wrapper.find('[data-skill-discard-question]')
      const openRow = async () => { await wrapper.get('[data-skill-edit]').trigger('click'); await flushPromises() }
      await openRow()
      expect([question().exists(), text(wrapper), wrapper.get('[data-skill-save]').element.disabled]).toEqual([true, '# mine', true])
      await wrapper.get('[data-skill-keep-editing]').trigger('click')
      expect([question().exists(), text(wrapper), wrapper.get('[data-skill-save]').element.disabled]).toEqual([false, '# mine', false])
      await openRow()
      await wrapper.get('[data-skill-discard]').trigger('click')
      expect([question().exists(), text(wrapper)]).toEqual([false, '# theirs'])
      await openRow()
      expect(question().exists()).toBe(false)
      // Text of a deleted skill is nowhere else, also when nobody changed it.
      mocks.api.updateSkill.mockReset().mockRejectedValue(missing())
      await save(wrapper); await wrapper.get('[data-skill-as-new]').trigger('click')
      await openRow()
      expect(question().exists()).toBe(true)
    })
    it('opens nothing and asks nothing while a save is running', async () => {
      for (const editFirst of [false, true]) {
        const wrapper = await edit(), button = () => wrapper.get('[data-skill-edit]')
        let saved, load
        mocks.api.updateSkill.mockReset().mockImplementation(() => new Promise(resolve => { saved = resolve }))
        mocks.api.skill.mockReset().mockImplementation(() => new Promise(resolve => { load = resolve }))
        if (editFirst) await button().trigger('click')
        await wrapper.get('[data-skill-save]').trigger('click')
        if (editFirst) load(newer)
        else await button().trigger('click')
        await flushPromises()
        expect(mocks.api.skill).toHaveBeenCalledTimes(editFirst ? 1 : 0)
        expect([button().element.disabled, wrapper.get('[data-skill-cancel]').element.disabled, wrapper.find('[data-skill-discard-question]').exists(), text(wrapper)]).toEqual([true, false, false, '# mine'])
        saved({}); await flushPromises()
        expect([button().element.disabled, wrapper.find('[data-skill-form]').exists()]).toEqual([false, false])
        wrapper.unmount()
      }
    })
    it('keeps the focus in the form when a notice comes and goes', async () => {
      const host = document.body.appendChild(document.createElement('div'))
      const focused = () => document.activeElement.getAttributeNames().find(name => name.startsWith('data-skill-'))
      const click = async (wrapper, name) => { const button = wrapper.get(`[${name}]`); button.element.focus(); await button.trigger('click'); await flushPromises() }
      for (const [refused, notice, choice, then] of [[changed(), 'data-skill-conflict', 'data-skill-keep', 'data-skill-content'], [changed(), 'data-skill-conflict', 'data-skill-take', 'data-skill-content'],
        [missing(), 'data-skill-gone', 'data-skill-as-new', 'data-skill-name'], [null, 'data-skill-discard-question', 'data-skill-keep-editing', 'data-skill-content'], [null, 'data-skill-discard-question', 'data-skill-discard', 'data-skill-content']]) {
        mocks.api.updateSkill.mockReset().mockRejectedValue(refused)
        const wrapper = await edit(host)
        await click(wrapper, refused ? 'data-skill-save' : 'data-skill-edit')
        expect(focused()).toBe(notice)
        await click(wrapper, choice)
        expect([choice, focused()]).toEqual([choice, then])
        wrapper.unmount()
      }
      host.remove()
    })
    it('says that a skill is gone when a version is restored', async () => {
      mocks.api.skillVersions.mockResolvedValue([{ version: 1, createdBy: 'me', comment: '', createdAt: '2026-07-01T10:00:00Z' }])
      mocks.api.restoreSkillVersion.mockRejectedValue(missing())
      const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
      await flushPromises()
      await wrapper.findAll('[data-skill-row]').find(r => r.text().includes('review-checklist')).get('[data-skill-history-toggle]').trigger('click'); await flushPromises()
      await wrapper.get('[data-skill-version-restore]').trigger('click'); await flushPromises()
      expect(wrapper.get('[data-skill-history-error]').text()).toBe('This skill was deleted, or you can no longer open it.')
    })
  })

  it('shows the attached files read-only when editing a skill with scripts', async () => {
    mocks.api.skill.mockResolvedValue({
      id: 'k1', name: 'review-checklist', description: '', content: '# body',
      projectId: null, files: [{ path: 'scripts/check.sh', content: 'true' }]
    })
    const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
    await flushPromises()
    const own = wrapper.findAll('[data-skill-row]').find(r => r.text().includes('review-checklist'))
    await own.get('[data-skill-edit]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-skill-files]').text()).toContain('scripts/check.sh')

    // Saving sends no files payload, so the backend keeps them.
    await wrapper.get('[data-skill-save]').trigger('click')
    await flushPromises()
    expect(mocks.api.updateSkill).toHaveBeenCalledWith('k1',
      expect.not.objectContaining({ files: expect.anything() }))
  })

  it('previews an old version inline', async () => {
    mocks.api.skillVersions.mockResolvedValue([
      { version: 1, name: 'review-checklist', createdBy: 'me', comment: '', createdAt: '2026-07-01T10:00:00Z' }
    ])
    mocks.api.skillVersion.mockResolvedValue({ content: '# old content' })
    const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
    await flushPromises()
    const own = wrapper.findAll('[data-skill-row]').find(r => r.text().includes('review-checklist'))
    await own.get('[data-skill-history-toggle]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-skill-version-view]').trigger('click')
    await flushPromises()
    expect(mocks.api.skillVersion).toHaveBeenCalledWith('k1', 1)
    expect(wrapper.get('[data-skill-version-preview]').text()).toContain('# old content')
  })

  it('rejects non-kebab-case names inline without calling the API', async () => {
    const wrapper = mount(SkillsPane, { props: { isAdmin: false } })
    await flushPromises()
    await wrapper.get('[data-skill-add]').trigger('click')
    await wrapper.get('[data-skill-name]').setValue('My Skill')
    await wrapper.get('[data-skill-save]').trigger('click')
    expect(wrapper.get('[data-skill-form-error]').text()).toContain('kebab-case')
    expect(mocks.api.createSkill).not.toHaveBeenCalled()
  })
})
