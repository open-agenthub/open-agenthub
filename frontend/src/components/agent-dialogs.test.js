// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import NewSessionDialog from './NewSessionDialog.vue'
import EditSessionDialog from './EditSessionDialog.vue'
import RoutineBrowserField from './RoutineBrowserField.vue'
import { resetToasts, toasts } from '../lib/toasts.js'
import DuplicateSessionDialog from './DuplicateSessionDialog.vue'
import CredentialsDialog from './CredentialsDialog.vue'

const mocks = vi.hoisted(() => ({
  api: {
    sessionDefaults: vi.fn().mockResolvedValue({ autoApprove: true }),
    getSession: vi.fn(), createSession: vi.fn(), updateSession: vi.fn(), duplicateSession: vi.fn(),
    getCredentialStatus: vi.fn(), storeCredentials: vi.fn(),
    deleteSubscriptionCredential: vi.fn(),
    addGitPat: vi.fn(), deleteGitPat: vi.fn(),
    getAllowedAgents: vi.fn()
  },
  config: { gitEnabled: false, scheduledBrowserEnabled: true }
}))
vi.mock('../api.js', () => ({ api: mocks.api, config: mocks.config }))
vi.mock('../auth.js', async original => ({ ...await original(), config: mocks.config }))

const RepoPickerStub = { template: '<div data-repo-picker></div>' }
const mountOptions = { global: { stubs: { RepoPicker: RepoPickerStub } } }
const baseSession = {
  id: 's1', title: 'Existing', mode: 'Autonomous', agent: 'Claude', authMode: 'Subscription',
  policy: { allowedTools: ['Read'], allowedMcpTools: [], allowedCommands: [] },
  repos: [], cpu: '500m', memory: '1Gi', prompt: 'Do the task'
}

describe('agent-aware session dialogs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Every login and key stored: an unattended session without one is refused before the request
    // (#700), and these tests are about what the request carries.
    mocks.api.getCredentialStatus.mockResolvedValue({ anthropicApiKey: true, openAiApiKey: true, cursorApiKey: true, openCodeApiKey: true,
      claudeSubscription: true, codexSubscription: true, cursorSubscription: true, openclawSubscription: true, opencodeSubscription: true })
    mocks.api.createSession.mockResolvedValue({ id: 'new' })
    mocks.api.updateSession.mockResolvedValue({ id: 's1' })
    mocks.api.duplicateSession.mockResolvedValue({ id: 'copy' })
    mocks.api.storeCredentials.mockResolvedValue(null)
    mocks.api.getAllowedAgents.mockResolvedValue({ agents: ['Claude', 'Codex', 'Cursor', 'OpenClaw', 'OpenCode'] })
  })

  it('hides disallowed agents in New Session', async () => {
    mocks.api.getAllowedAgents.mockResolvedValue({ agents: ['Claude', 'Codex'] })
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    expect(wrapper.find('[data-agent-option="Claude"]').exists()).toBe(true)
    expect(wrapper.find('[data-agent-option="Codex"]').exists()).toBe(true)
    expect(wrapper.find('[data-agent-option="Cursor"]').exists()).toBe(false)
    expect(wrapper.find('[data-agent-option="OpenClaw"]').exists()).toBe(false)
  })

  it('shows the API 403 message when creating with a disallowed agent', async () => {
    const err = new Error("403 Agent 'OpenClaw' is not allowed on this instance. Ask an administrator to enable it, or choose a different agent.")
    err.status = 403
    mocks.api.createSession.mockRejectedValue(err)
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    await wrapper.get('[data-agent-option="OpenClaw"]').trigger('click')
    await wrapper.get('[data-submit]').trigger('click')
    await flushPromises()
    expect(wrapper.get('.err').text()).toContain("Agent 'OpenClaw' is not allowed")
  })

  it('creates a Codex API-key autonomous session with an exact structured policy', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await wrapper.get('[data-agent-option="Codex"]').trigger('click')
    await wrapper.get('[data-auth-option="ApiKey"]').trigger('click')
    await wrapper.get('[data-autonomous]').setValue(true)
    await wrapper.get('[data-advanced]').trigger('click')
    await wrapper.get('[data-policy="allowedTools"]').setValue('Read\nEdit')
    await wrapper.get('[data-policy="allowedMcpTools"]').setValue('')
    await wrapper.get('[data-policy="allowedCommands"]').setValue('git status')
    await wrapper.get('[data-submit]').trigger('click')

    expect(mocks.api.createSession.mock.lastCall[0]).toEqual(expect.objectContaining({
      agent: 'Codex', authMode: 'ApiKey',
      policy: { allowedTools: ['Read', 'Edit'], allowedMcpTools: [], allowedCommands: ['git status'] }
    }))
    expect(mocks.api.createSession.mock.calls[0][0]).not.toHaveProperty('allowedTools')
  })

  it('creates a Codex session on a custom endpoint and names the Responses API it needs', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await wrapper.get('[data-agent-option="Codex"]').trigger('click')
    await wrapper.get('[data-auth-option="CustomEndpoint"]').trigger('click')
    expect(wrapper.get('[data-endpoint-protocol]').text()).toContain('/v1/responses')
    expect(wrapper.find('[data-account-choice]').exists()).toBe(false)
    await wrapper.get('[data-endpoint-url]').setValue('https://llm.example.com/v1')
    await wrapper.get('[data-endpoint-model] [data-model-input]').setValue('qwen3-coder-30b')
    await wrapper.get('[data-submit]').trigger('click')

    expect(mocks.api.createSession.mock.lastCall[0]).toEqual(expect.objectContaining({
      agent: 'Codex', authMode: 'CustomEndpoint',
      modelEndpointUrl: 'https://llm.example.com/v1', modelName: 'qwen3-coder-30b'
    }))
  })

  it('drops the custom endpoint when switching to an agent that cannot use one', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await wrapper.get('[data-auth-option="CustomEndpoint"]').trigger('click')
    await wrapper.get('[data-agent-option="Cursor"]').trigger('click')

    expect(wrapper.find('[data-auth-option="CustomEndpoint"]').exists()).toBe(false)
    expect(wrapper.find('[data-endpoint-choice]').exists()).toBe(false)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0]).toMatchObject({ agent: 'Cursor', authMode: 'Subscription' })
    expect(mocks.api.createSession.mock.calls[0][0]).not.toHaveProperty('modelEndpointUrl')
  })

  it('edits the model of a custom-endpoint session and hides account failover', async () => {
    const session = { ...baseSession, mode: 'Interactive', authMode: 'CustomEndpoint',
      modelEndpointUrl: 'https://llm.example.com/v1', modelName: 'old-model' }
    const wrapper = mount(EditSessionDialog, { props: { session, projects: [] }, ...mountOptions })
    await flushPromises()
    expect(wrapper.get('[data-endpoint-url]').element.value).toBe('https://llm.example.com/v1')
    expect(wrapper.find('.failover-field').exists()).toBe(false)
    await wrapper.get('[data-endpoint-model] [data-model-input]').setValue('new-model')
    await wrapper.get('[data-submit]').trigger('click')
    await flushPromises()

    expect(mocks.api.updateSession).toHaveBeenCalledWith('s1', expect.objectContaining({
      authMode: 'CustomEndpoint', modelEndpointUrl: 'https://llm.example.com/v1', modelName: 'new-model'
    }))
  })

  it('creates a Cursor API-key autonomous session', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await wrapper.get('[data-agent-option="Cursor"]').trigger('click')
    await wrapper.get('[data-auth-option="ApiKey"]').trigger('click')
    expect(wrapper.find('[data-auth-option="Auto"]').exists()).toBe(false)
    await wrapper.get('[data-autonomous]').setValue(true)
    await wrapper.get('[data-advanced]').trigger('click')
    expect(wrapper.get('[data-policy="allowedTools"]').attributes('placeholder')).toContain('Shell(')
    expect(wrapper.get('[data-policy="allowedTools"]').attributes('placeholder')).toContain('Read(**)')
    expect(wrapper.find('[data-policy="allowedCommands"]').exists()).toBe(false)
    await wrapper.get('[data-submit]').trigger('click')

    expect(mocks.api.createSession.mock.lastCall[0]).toEqual(expect.objectContaining({
      agent: 'Cursor', authMode: 'ApiKey',
      policy: expect.objectContaining({ allowedCommands: [] })
    }))
  })

  it('creates an OpenCode API-key autonomous session with hub-named tools and commands', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await wrapper.get('[data-agent-option="OpenCode"]').trigger('click')
    await wrapper.get('[data-auth-option="ApiKey"]').trigger('click')
    expect(wrapper.find('[data-openclaw-source]').exists()).toBe(false)
    await wrapper.get('[data-autonomous]').setValue(true)
    await wrapper.get('[data-advanced]').trigger('click')
    expect(wrapper.get('[data-policy="allowedTools"]').attributes('placeholder')).toContain('Glob')
    expect(wrapper.find('[data-policy="allowedCommands"]').exists()).toBe(true)
    await wrapper.get('[data-submit]').trigger('click')

    const payload = mocks.api.createSession.mock.calls[0][0]
    expect(payload).toMatchObject({
      agent: 'OpenCode', authMode: 'ApiKey',
      policy: { allowedTools: ['Read', 'Edit', 'Glob', 'Grep'], allowedCommands: ['git status', 'npm test'] }
    })
    expect(payload).not.toHaveProperty('openClawApiKeySource')
  })

  it('creates an OpenClaw API-key session with a selected key source', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await wrapper.get('[data-agent-option="OpenClaw"]').trigger('click')
    await wrapper.get('[data-auth-option="ApiKey"]').trigger('click')
    expect(wrapper.find('[data-auth-option="Auto"]').exists()).toBe(false)
    expect(wrapper.find('[data-openclaw-source]').exists()).toBe(true)
    await wrapper.get('[data-openclaw-source-option="OpenAI"]').trigger('click')
    await wrapper.get('[data-autonomous]').setValue(true)
    await wrapper.get('[data-submit]').trigger('click')

    expect(mocks.api.createSession.mock.lastCall[0]).toEqual(expect.objectContaining({
      agent: 'OpenClaw', authMode: 'ApiKey', openClawApiKeySource: 'OpenAI'
    }))
  })

  it('omits openClawApiKeySource for OpenClaw subscription and other agents', async () => {
    const openClaw = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await openClaw.get('[data-agent-option="OpenClaw"]').trigger('click')
    expect(openClaw.find('[data-openclaw-source]').exists()).toBe(false)
    await openClaw.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0]).not.toHaveProperty('openClawApiKeySource')

    mocks.api.createSession.mockClear()
    const claude = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await claude.get('[data-auth-option="ApiKey"]').trigger('click')
    expect(claude.find('[data-openclaw-source]').exists()).toBe(false)
    await claude.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0]).not.toHaveProperty('openClawApiKeySource')
  })

  it('edits and duplicates OpenClaw ApiKey source selections', async () => {
    const session = {
      ...baseSession,
      agent: 'OpenClaw',
      authMode: 'ApiKey',
      openClawApiKeySource: 'Anthropic'
    }
    const edit = mount(EditSessionDialog, { props: { session, projects: [] }, ...mountOptions })
    expect(edit.find('[data-openclaw-source]').exists()).toBe(true)
    await edit.get('[data-openclaw-source-option="Cursor"]').trigger('click')
    await edit.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession).toHaveBeenCalledWith('s1', expect.objectContaining({
      agent: 'OpenClaw', authMode: 'ApiKey', openClawApiKeySource: 'Cursor'
    }))

    const duplicate = mount(DuplicateSessionDialog, { props: { session, projects: [] } })
    expect(duplicate.find('[data-openclaw-source-option="Anthropic"]').classes()).toContain('on')
    await duplicate.get('[data-openclaw-source-option="OpenAI"]').trigger('click')
    await duplicate.get('[data-submit]').trigger('click')
    expect(mocks.api.duplicateSession).toHaveBeenCalledWith('s1', expect.objectContaining({
      agent: 'OpenClaw', authMode: 'ApiKey', openClawApiKeySource: 'OpenAI'
    }))
  })

  it('sends the choice about the repository\'s agent settings only when it changed', async () => {
    mocks.api.rememberRepositorySettings = vi.fn().mockResolvedValue()
    const repos = [{ url: 'https://example.com/a.git' }]
    for (const [stored, shown] of [[undefined, true], [false, false]]) {
      const edit = mount(EditSessionDialog, { props: { session: { ...baseSession, repos, repositorySettings: stored }, projects: [] }, ...mountOptions })
      const box = edit.get('[data-repository-settings]')
      expect(box.element.checked).toBe(shown)
      await edit.get('[data-submit]').trigger('click'); await flushPromises()
      expect(mocks.api.updateSession.mock.calls.at(-1)[1]).not.toHaveProperty('repositorySettings')
      await box.setValue(!shown)
      await edit.get('[data-submit]').trigger('click'); await flushPromises()
      expect(mocks.api.updateSession.mock.calls.at(-1)[1].repositorySettings).toBe(!shown)
      expect(mocks.api.rememberRepositorySettings).toHaveBeenLastCalledWith([repos[0].url], !shown)
      edit.unmount()
    }
  })

  it('leaves the repository\'s agent settings out when an unlisted repository is added, and never switches them on', async () => {
    const own = { url: 'https://example.com/a.git', providerId: 'p' }, other = { url: 'https://elsewhere.example.com/c/d.git' }, listed = { url: 'https://example.com/e.git', providerId: 'p' }
    const RepoPicker = { props: ['modelValue'], emits: ['update:modelValue'], template: '<div />' }
    for (const [stored, added, choices, touch, expected] of [[true, other, {}, null, false], [true, listed, {}, null, true], [true, listed, { 'example.com/e': false }, null, false],
      [false, listed, {}, null, false], [true, other, {}, true, true]]) {
      Object.assign(mocks.api, { repositorySettings: vi.fn().mockResolvedValue(choices), rememberRepositorySettings: vi.fn().mockResolvedValue() })
      const edit = mount(EditSessionDialog, { props: { session: { ...baseSession, repos: [own], repositorySettings: stored }, projects: [] }, ...mountOptions, global: { ...mountOptions.global, stubs: { ...mountOptions.global?.stubs, RepoPicker } } })
      edit.findComponent(RepoPicker).vm.$emit('update:modelValue', [own, added]); await flushPromises()
      const box = edit.get('[data-repository-settings]')
      if (touch !== null) await box.setValue(touch)
      expect(box.element.checked, JSON.stringify([stored, added, choices, touch])).toBe(expected)
      await edit.get('[data-submit]').trigger('click'); await flushPromises()
      const sent = mocks.api.updateSession.mock.calls.at(-1)[1]
      expect(sent.repositorySettings).toBe(expected === stored ? undefined : expected)
      expect(mocks.api.rememberRepositorySettings).not.toHaveBeenCalled()
      // Taking it away again gives the session's own value back.
      if (touch === null) { edit.findComponent(RepoPicker).vm.$emit('update:modelValue', [own]); await flushPromises(); expect(box.element.checked).toBe(stored) }
      edit.unmount()
    }
  })

  it('says what the box shows for the first repository of a session, and remembers only a tick', async () => {
    const first = { url: 'https://example.com/a.git', providerId: 'p' }
    const RepoPicker = { props: ['modelValue'], emits: ['update:modelValue', 'listed'], template: '<div />' }
    for (const [mode, choices, tick, expected] of [['OffUnlessChosen', {}, true, true], ['OffUnlessChosen', { 'example.com/a': true }, null, true], ['OffUnlessChosen', {}, null, false], ['AsToday', {}, null, true], ['AsToday', {}, false, false]]) {
      Object.assign(mocks.api, { repositorySettings: vi.fn().mockResolvedValue(choices), rememberRepositorySettings: vi.fn().mockResolvedValue() })
      mocks.api.sessionDefaults.mockResolvedValue({ autoApprove: true, repositorySettings: mode })
      const edit = mount(EditSessionDialog, { props: { session: { ...baseSession, repos: [], repositorySettings: null }, projects: [] }, ...mountOptions, global: { ...mountOptions.global, stubs: { ...mountOptions.global?.stubs, RepoPicker } } })
      edit.findComponent(RepoPicker).vm.$emit('update:modelValue', [first]); await flushPromises()
      if (tick !== null) await edit.get('[data-repository-settings]').setValue(tick)
      expect(edit.get('[data-repository-settings]').element.checked).toBe(expected)
      mocks.api.updateSession.mockClear()
      await edit.get('[data-submit]').trigger('click'); await flushPromises()
      expect(mocks.api.updateSession.mock.calls.at(-1)[1].repositorySettings).toBe(expected)
      expect(mocks.api.rememberRepositorySettings.mock.calls).toEqual(tick === null ? [] : [[[first.url], expected]])
      edit.unmount()
    }
    mocks.api.sessionDefaults.mockResolvedValue({ autoApprove: true })
  })

  it('takes back what it knew for an added repository when it cannot ask again', async () => {
    const own = { url: 'https://example.com/a.git', providerId: 'p' }, added = { url: 'https://example.com/e.git', providerId: 'p' }
    const RepoPicker = { props: ['modelValue'], emits: ['update:modelValue', 'listed'], template: '<div />' }
    for (const answer of [() => Promise.reject(new Error('offline')), () => new Promise(() => {}), () => Promise.resolve({ autoApprove: true, repositorySettings: 'OffUnlessChosen' })]) {
      Object.assign(mocks.api, { repositorySettings: vi.fn().mockResolvedValue({}), rememberRepositorySettings: vi.fn().mockResolvedValue() })
      mocks.api.sessionDefaults.mockResolvedValue({ autoApprove: true, repositorySettings: 'AsToday' })
      const edit = mount(EditSessionDialog, { props: { session: { ...baseSession, repos: [own] }, projects: [] }, ...mountOptions, global: { ...mountOptions.global, stubs: { ...mountOptions.global?.stubs, RepoPicker } } })
      edit.findComponent(RepoPicker).vm.$emit('update:modelValue', [own, added]); await flushPromises()
      expect(edit.get('[data-repository-settings]').element.checked).toBe(true)
      mocks.api.sessionDefaults.mockImplementation(answer)
      mocks.api.updateSession.mockClear()
      vi.useFakeTimers()
      try { await edit.get('[data-submit]').trigger('click'); await vi.advanceTimersByTimeAsync(3100) } finally { vi.useRealTimers() }
      await flushPromises()
      expect(mocks.api.updateSession.mock.calls.at(-1)[1].repositorySettings).toBe(false)
      edit.unmount()
    }
    mocks.api.sessionDefaults.mockReset().mockResolvedValue({ autoApprove: true })
  })

  it('follows the administrator for a repository that is added, and leaves the others alone', async () => {
    const own = { url: 'https://example.com/a.git', providerId: 'p' }, added = { url: 'https://example.com/e.git', providerId: 'p' }
    const RepoPicker = { props: ['modelValue'], emits: ['update:modelValue', 'listed'], template: '<div />' }
    for (const [repos, mode, expected] of [[[own, added], 'OffUnlessChosen', false], [[own, added], 'AsToday', undefined], [[own], 'OffUnlessChosen', undefined]]) {
      Object.assign(mocks.api, { repositorySettings: vi.fn().mockResolvedValue({}), rememberRepositorySettings: vi.fn().mockResolvedValue() })
      mocks.api.sessionDefaults.mockResolvedValue({ autoApprove: true, repositorySettings: mode })
      const edit = mount(EditSessionDialog, { props: { session: { ...baseSession, repos: [own] }, projects: [] }, ...mountOptions, global: { ...mountOptions.global, stubs: { ...mountOptions.global?.stubs, RepoPicker } } })
      edit.findComponent(RepoPicker).vm.$emit('update:modelValue', repos); await flushPromises()
      expect(edit.get('[data-repository-settings]').element.checked).toBe(expected !== false)
      mocks.api.updateSession.mockClear()
      await edit.get('[data-submit]').trigger('click'); await flushPromises()
      expect(mocks.api.updateSession.mock.calls.at(-1)[1].repositorySettings).toBe(expected)
      edit.unmount()
    }
    mocks.api.sessionDefaults.mockResolvedValue({ autoApprove: true })
  })

  it('never turns the repository box on after Save was clicked, and restarts nothing that was not offered', async () => {
    const own = { url: 'https://example.com/a.git', providerId: 'p' }, other = { url: 'https://elsewhere.example.com/c/d.git' }, known = { url: 'https://example.com/e.git', providerId: 'p' }
    const RepoPicker = { props: ['modelValue'], emits: ['update:modelValue', 'listed'], template: '<div />' }
    for (const [added, choices, listed, shown, expected] of [[other, { 'elsewhere.example.com/c/d': true }, null, false, false], [other, {}, 'elsewhere.example.com/c/d', false, false],
      [known, { 'example.com/e': false }, null, true, false]]) {
      let answer
      Object.assign(mocks.api, { repositorySettings: vi.fn(() => new Promise(resolve => { answer = resolve })), rememberRepositorySettings: vi.fn().mockResolvedValue(), applySessionResources: vi.fn() })
      const edit = mount(EditSessionDialog, { props: { session: { ...baseSession, phase: 'Running', repos: [own], repositorySettings: true }, projects: [] }, ...mountOptions, global: { ...mountOptions.global, stubs: { ...mountOptions.global?.stubs, RepoPicker } } })
      const picker = edit.findComponent(RepoPicker)
      picker.vm.$emit('update:modelValue', [own, added]); await flushPromises()
      expect(edit.get('[data-repository-settings]').element.checked).toBe(shown)
      await edit.find('[data-resources-restart] input').exists() && await edit.get('[data-resources-restart] input').setValue(false)
      mocks.api.updateSession.mockClear()
      await edit.get('[data-submit]').trigger('click')
      if (listed) picker.vm.$emit('listed', listed)
      answer(choices); await flushPromises()
      expect(mocks.api.updateSession.mock.calls.at(-1)[1].repositorySettings, JSON.stringify(choices) + listed).toBe(expected)
      expect(mocks.api.applySessionResources).not.toHaveBeenCalled()
      edit.unmount()
    }
  })

  it('hides shell command prefixes when editing or duplicating a Cursor session', async () => {
    const cursorSession = {
      ...baseSession,
      agent: 'Cursor',
      authMode: 'ApiKey',
      policy: { allowedTools: ['Read(**)'], allowedMcpTools: [], allowedCommands: [] }
    }
    const edit = mount(EditSessionDialog, { props: { session: cursorSession, projects: [] }, ...mountOptions })
    await edit.get('[data-advanced]').trigger('click')
    expect(edit.get('[data-policy="allowedTools"]').attributes('placeholder')).toContain('Write(')
    expect(edit.find('[data-policy="allowedCommands"]').exists()).toBe(false)

    const duplicate = mount(DuplicateSessionDialog, { props: { session: cursorSession, projects: [] } })
    await duplicate.get('[data-advanced]').trigger('click')
    expect(duplicate.find('[data-policy="allowedCommands"]').exists()).toBe(false)
    expect(duplicate.find('[data-auth-option="Auto"]').exists()).toBe(false)
  })

  it('creates Claude automation with native MCP rules and exact shell command semantics', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await wrapper.get('[data-autonomous]').setValue(true)
    await wrapper.get('[data-advanced]').trigger('click')
    expect(wrapper.get('[data-policy="allowedCommands"]').element.previousElementSibling.textContent).toContain('Exact shell commands')
    expect(wrapper.get('[data-claude-command-semantics]').text()).toContain('compound commands are rejected')
    await wrapper.get('[data-policy="allowedMcpTools"]').setValue('mcp__docs__search\nmcp__git__*')
    await wrapper.get('[data-policy="allowedCommands"]').setValue('git status')
    await wrapper.get('[data-submit]').trigger('click')

    expect(mocks.api.createSession.mock.lastCall[0]).toEqual(expect.objectContaining({
      agent: 'Claude',
      policy: expect.objectContaining({
        allowedMcpTools: ['mcp__docs__search', 'mcp__git__*'],
        allowedCommands: ['git status']
      })
    }))
  })

  it('edits Claude automation with the same exact shell command semantics', async () => {
    const wrapper = mount(EditSessionDialog, {
      props: { session: baseSession, projects: [] },
      ...mountOptions
    })
    await wrapper.get('[data-advanced]').trigger('click')
    expect(wrapper.get('[data-policy="allowedCommands"]').element.previousElementSibling.textContent).toContain('Exact shell commands')
    expect(wrapper.get('[data-claude-command-semantics]').text()).toContain('compound commands are rejected')
    await wrapper.get('[data-policy="allowedMcpTools"]').setValue('mcp__docs__search')
    await wrapper.get('[data-policy="allowedCommands"]').setValue('npm test')
    await wrapper.get('[data-submit]').trigger('click')

    expect(mocks.api.updateSession).toHaveBeenCalledWith('s1', expect.objectContaining({
      policy: {
        allowedTools: ['Read'],
        allowedMcpTools: ['mcp__docs__search'],
        allowedCommands: ['npm test']
      }
    }))
  })

  it('duplicates Claude automation with the same exact shell command semantics', async () => {
    const wrapper = mount(DuplicateSessionDialog, {
      props: { session: baseSession, projects: [] }
    })
    await wrapper.get('[data-advanced]').trigger('click')
    expect(wrapper.get('[data-policy="allowedCommands"]').element.previousElementSibling.textContent).toContain('Exact shell commands')
    expect(wrapper.get('[data-claude-command-semantics]').text()).toContain('compound commands are rejected')
    await wrapper.get('[data-policy="allowedMcpTools"]').setValue('mcp__docs__search')
    await wrapper.get('[data-policy="allowedCommands"]').setValue('dotnet test')
    await wrapper.get('[data-submit]').trigger('click')

    expect(mocks.api.duplicateSession).toHaveBeenCalledWith('s1', expect.objectContaining({
      agent: 'Claude',
      policy: {
        allowedTools: ['Read'],
        allowedMcpTools: ['mcp__docs__search'],
        allowedCommands: ['dotnet test']
      }
    }))
  })

  it('changes untouched New-session policy defaults with the selected provider', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await wrapper.get('[data-agent-option="Codex"]').trigger('click')
    await wrapper.get('[data-autonomous]').setValue(true)
    await wrapper.get('[data-advanced]').trigger('click')
    expect(wrapper.get('[data-policy="allowedTools"]').element.value).not.toContain('Bash(git*)')
    expect(wrapper.get('[data-policy="allowedCommands"]').element.value).toContain('git status')
  })

  it('resets untouched policy to Cursor defaults when switching from Codex', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await wrapper.get('[data-agent-option="Codex"]').trigger('click')
    await wrapper.get('[data-autonomous]').setValue(true)
    await wrapper.get('[data-advanced]').trigger('click')
    expect(wrapper.get('[data-policy="allowedTools"]').element.value).toContain('Read')
    expect(wrapper.get('[data-policy="allowedTools"]').element.value).toContain('Edit')

    await wrapper.get('[data-agent-option="Cursor"]').trigger('click')
    expect(wrapper.get('[data-policy="allowedTools"]').element.value).toContain('Shell(')
    expect(wrapper.get('[data-policy="allowedTools"]').element.value).toContain('Read(**)')
    expect(wrapper.get('[data-policy="allowedTools"]').element.value).toContain('Write(**)')
    expect(wrapper.get('[data-policy="allowedTools"]').element.value).not.toContain('Edit')
    expect(wrapper.find('[data-policy="allowedCommands"]').exists()).toBe(false)
  })

  it('hides automation policy in Interactive but retains it across mode toggles', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await wrapper.get('[data-autonomous]').setValue(true)
    await wrapper.get('[data-advanced]').trigger('click')
    await wrapper.get('[data-policy="allowedCommands"]').setValue('npm test')
    await wrapper.get('[data-autonomous]').setValue(false)
    expect(wrapper.find('[data-policy="allowedCommands"]').exists()).toBe(false)
    await wrapper.get('[data-autonomous]').setValue(true)
    expect(wrapper.get('[data-policy="allowedCommands"]').element.value).toBe('npm test')
  })

  it('edits agent, auth, and policy while exposing legacy Auto only on migrated sessions', async () => {
    const wrapper = mount(EditSessionDialog, {
      props: { session: { ...baseSession, authMode: 'Auto', allowedTools: ['Read'], policy: null }, projects: [] },
      ...mountOptions
    })
    expect(wrapper.find('[data-auth-option="Auto"]').exists()).toBe(true)
    await wrapper.get('[data-agent-option="Codex"]').trigger('click')
    expect(wrapper.find('[data-auth-option="Auto"]').exists()).toBe(false)
    await wrapper.get('[data-auth-option="ApiKey"]').trigger('click')
    await wrapper.get('[data-advanced]').trigger('click')
    await wrapper.get('[data-policy="allowedCommands"]').setValue('dotnet test')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession).toHaveBeenCalledWith('s1', expect.objectContaining({
      agent: 'Codex', authMode: 'ApiKey',
      policy: { allowedTools: ['Read'], allowedMcpTools: [], allowedCommands: ['dotnet test'] }
    }))
  })

  it('treats migrated Auto as read-only and omits it from an unchanged edit payload', async () => {
    const wrapper = mount(EditSessionDialog, {
      props: { session: { ...baseSession, mode: 'Interactive', authMode: 'Auto' }, projects: [] },
      ...mountOptions
    })
    expect(wrapper.get('[data-auth-option="Auto"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-submit]').trigger('click')
    const payload = mocks.api.updateSession.mock.calls[0][1]
    expect(payload).not.toHaveProperty('authMode')
    expect(payload).not.toHaveProperty('agent')
  })

  it('resubmits an explicitly empty automated Edit policy as default deny', async () => {
    const wrapper = mount(EditSessionDialog, {
      props: { session: { ...baseSession, policy: { allowedTools: [], allowedMcpTools: [], allowedCommands: [] } }, projects: [] },
      ...mountOptions
    })
    await wrapper.get('[data-advanced]').trigger('click')
    expect(wrapper.get('[data-policy="allowedTools"]').element.value).toBe('')
    expect(wrapper.get('[data-policy="allowedMcpTools"]').element.value).toBe('')
    expect(wrapper.get('[data-policy="allowedCommands"]').element.value).toBe('')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[0][1].policy).toEqual({
      allowedTools: [], allowedMcpTools: [], allowedCommands: []
    })
  })

  it('edits a scheduled cron expression and shows the saved next run', async () => {
    const wrapper = mount(EditSessionDialog, {
      props: { session: { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *', nextRunAt: '2026-10-23T06:00:00Z' }, projects: [] }, ...mountOptions
    })
    expect(wrapper.get('[data-schedule]').element.value).toBe('0 6 * * *')
    expect(wrapper.get('[data-next-run]').text()).toContain('06:00 (Etc/UTC)')
    expect(wrapper.get('[data-time-zone]').element.value).toBe('Etc/UTC')
    await wrapper.get('[data-time-zone]').setValue('Europe/Berlin')
    await wrapper.get('[data-schedule]').setValue('0 9 * * 1-5')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession).toHaveBeenCalledWith(baseSession.id, expect.objectContaining({ schedule: '0 9 * * 1-5', timeZone: 'Europe/Berlin' }))
    expect(mocks.api.updateSession.mock.calls[0][1]).not.toHaveProperty('agent')
  })

  it('keeps scheduled edit restrictions honest by hiding ignored runtime controls', () => {
    const wrapper = mount(EditSessionDialog, { props: { session: { ...baseSession, mode: 'Scheduled' }, projects: [] }, ...mountOptions })
    expect(wrapper.find('[data-agent-card]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Duplicate the routine and change them in the copy.')
  })

  it('duplicates with explicit agent, auth, and structured policy selections', async () => {
    const wrapper = mount(DuplicateSessionDialog, { props: { session: baseSession, projects: [] } })
    await wrapper.get('[data-agent-option="Codex"]').trigger('click')
    await wrapper.get('[data-auth-option="ApiKey"]').trigger('click')
    await wrapper.get('[data-advanced]').trigger('click')
    await wrapper.get('[data-policy="allowedCommands"]').setValue('npm test')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.duplicateSession).toHaveBeenCalledWith('s1', expect.objectContaining({
      agent: 'Codex', authMode: 'ApiKey',
      policy: { allowedTools: ['Read'], allowedMcpTools: [], allowedCommands: ['npm test'] }
    }))
  })

  it('shows legacy Auto when duplicating a migrated Claude session', () => {
    const wrapper = mount(DuplicateSessionDialog, {
      props: { session: { ...baseSession, authMode: 'Auto' }, projects: [] }
    })
    expect(wrapper.find('[data-auth-option="Auto"]').exists()).toBe(true)
  })

  it('resubmits an explicitly empty automated Duplicate policy as default deny', async () => {
    const wrapper = mount(DuplicateSessionDialog, {
      props: { session: { ...baseSession, policy: { allowedTools: [], allowedMcpTools: [], allowedCommands: [] } }, projects: [] }
    })
    await wrapper.get('[data-advanced]').trigger('click')
    expect(wrapper.get('[data-policy="allowedTools"]').element.value).toBe('')
    expect(wrapper.get('[data-policy="allowedMcpTools"]').element.value).toBe('')
    expect(wrapper.get('[data-policy="allowedCommands"]').element.value).toBe('')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.duplicateSession.mock.calls[0][1].policy).toEqual({
      allowedTools: [], allowedMcpTools: [], allowedCommands: []
    })
  })

  it('offers the system prompt in Interactive too and sends it on create', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    // Unlike the task, the standing rules are not tied to automation, so no mode toggle is needed.
    expect(wrapper.find('[data-system-prompt]').exists()).toBe(true)
    await wrapper.get('[data-system-prompt]').setValue('  You review, you do not commit.  ')
    expect(wrapper.get('[data-system-prompt-count]').text()).toMatch(/^177 \/ 20[,.  ]?000 with the rules/)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.lastCall[0]).toEqual(expect.objectContaining({
      systemPrompt: expect.stringMatching(/^You review, you do not commit\.\n\nBefore you /)
    }))
  })

  it.each([true, false])('uses the instance default %s and submits a per-session override', async autoApprove => {
    mocks.api.sessionDefaults.mockResolvedValueOnce({ autoApprove })
    const wrapper = mount(NewSessionDialog, mountOptions)
    await flushPromises()
    const checkbox = wrapper.get('[data-new-auto-approve]')
    expect(checkbox.element.checked).toBe(autoApprove)
    await checkbox.setValue(!autoApprove)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0].autoApprove).toBe(!autoApprove)
  })

  it('sends no system prompt when the field is left blank on create', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    // The three "ask before" rules are sentences in it (#783); without them nothing is sent.
    for (const rule of wrapper.findAll('[data-rule]')) await rule.setValue(false)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0].systemPrompt).toBeNull()
  })

  it('refuses to save or duplicate with a system prompt over the limit, and keeps all of it', async () => {
    const long = 'x'.repeat(20001)
    for (const [dialog, call] of [[EditSessionDialog, 'updateSession'], [DuplicateSessionDialog, 'duplicateSession']]) {
      const wrapper = mount(dialog, { props: { session: { ...baseSession, mode: 'Interactive' }, projects: [] }, ...mountOptions })
      await flushPromises()
      await wrapper.get('[data-system-prompt]').setValue(long)
      await wrapper.get('[data-submit]').trigger('click')
      await flushPromises()
      expect(mocks.api[call], call).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('longer than 20,000 characters')
      expect(wrapper.get('[data-system-prompt]').element.value).toHaveLength(20001)
      wrapper.unmount()
    }
  })

  it('prefills the system prompt on edit and sends an empty string to clear it', async () => {
    const wrapper = mount(EditSessionDialog, {
      props: { session: { ...baseSession, systemPrompt: 'be terse' }, projects: [] },
      ...mountOptions
    })
    expect(wrapper.get('[data-system-prompt]').element.value).toBe('be terse')
    await wrapper.get('[data-system-prompt]').setValue('be precise')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ systemPrompt: 'be precise' }))

    mocks.api.updateSession.mockClear()
    await wrapper.get('[data-system-prompt]').setValue('')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[0][1].systemPrompt).toBe('')
  })

  it('shows a scheduled session’s system prompt read-only and leaves it out of the payload', async () => {
    const wrapper = mount(EditSessionDialog, {
      props: { session: { ...baseSession, mode: 'Scheduled', systemPrompt: 'be terse' }, projects: [] },
      ...mountOptions
    })
    const field = wrapper.get('[data-system-prompt]')
    expect(field.element.value).toBe('be terse')
    expect(field.attributes('readonly')).toBeDefined()
    expect(wrapper.text()).toContain('Fixed for a scheduled session — duplicate the session to change it.')
    await wrapper.get('[data-submit]').trigger('click')
    // The backend rejects the field for scheduled sessions; sending it would turn a rename into a 400.
    expect(mocks.api.updateSession.mock.calls[0][1]).not.toHaveProperty('systemPrompt')
  })

  it('leaves untouched upload sites alone and warns before switching them off', async () => {
    const session = { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *', prompt: 'Report',
      scheduledBrowser: true, routineUploadSites: ['https://example.com'] }
    const wrapper = mount(EditSessionDialog, { props: { session, projects: [] }, ...mountOptions })
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[0][1]).not.toHaveProperty('routineUploadSites')
    await wrapper.get('[data-routine-upload-sites]').setValue('')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[1][1].routineUploadSites).toEqual([])
    await wrapper.get('[data-routine-browser-switch]').setValue(false)
    expect(wrapper.text()).toContain('clears all allowed upload websites')
    expect(wrapper.find('[data-routine-upload-sites]').exists()).toBe(false)
  })

  it.each(['keep', 'take', 'off'])('keeps the edited websites through a conflict and lets the owner choose %s', async choice => {
    const session = { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *', prompt: 'Report',
      scheduledBrowser: true, routineUploadSites: ['https://example.com'] }
    const wrapper = mount(EditSessionDialog, { props: { session, projects: [] }, ...mountOptions })
    const edited = ['https://example.com', 'https://other.example.com']
    const saved = ['https://reports.example.com']
    await wrapper.get('[data-routine-upload-sites]').setValue(edited.join('\n'))
    await wrapper.setProps({ session: { ...session, routineUploadSites: saved } })
    mocks.api.updateSession.mockRejectedValueOnce({ status: 409, code: 'upload_sites_changed', body: { sites: saved } })
    await wrapper.get('[data-submit]').trigger('click')
    await flushPromises()
    expect(mocks.api.updateSession.mock.calls[0][1].expectedRoutineUploadSites).toEqual(session.routineUploadSites)
    expect(wrapper.get('[data-sites-conflict]').text()).toContain(saved[0])
    expect(wrapper.get('[data-routine-upload-sites]').element.value).toBe(edited.join('\n'))
    expect(wrapper.get('[data-submit]').element.disabled).toBe(true)
    if (choice === 'off') await wrapper.get('[data-routine-browser-switch]').setValue(false)
    else await wrapper.get('[data-sites-' + choice + ']').trigger('click')
    expect(wrapper.find('[data-sites-conflict]').exists()).toBe(false)
    await wrapper.get('[data-submit]').trigger('click')
    const patch = mocks.api.updateSession.mock.calls[1][1]
    if (choice === 'keep') expect(patch).toMatchObject({ expectedRoutineUploadSites: saved, routineUploadSites: edited })
    else expect(patch).not.toHaveProperty('routineUploadSites')
    if (choice === 'off') expect(patch.scheduledBrowser).toBe(false)
  })

  it('switches the browser of a routine and sends that only when changed', async () => {
    const routine = { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *', prompt: 'Summarise the night', scheduledBrowser: false }
    const wrapper = mount(EditSessionDialog, { props: { session: routine, projects: [] }, ...mountOptions })
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[0][1]).not.toHaveProperty('scheduledBrowser')
    await wrapper.get('[data-routine-browser-switch]').setValue(true)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[1][1]).toMatchObject({ scheduledBrowser: true })
    // Where the administrator has switched it off since, the owner can still take it back.
    mocks.config.scheduledBrowserEnabled = false
    try {
      const off = mount(EditSessionDialog, { props: { session: { ...routine, scheduledBrowser: true }, projects: [] }, ...mountOptions })
      expect(off.get('[data-routine-browser-switch]').element.disabled).toBe(false)
      await off.get('[data-routine-browser-switch]').setValue(false)
      expect(off.get('[data-routine-browser-switch]').element.disabled).toBe(true)
    } finally { mocks.config.scheduledBrowserEnabled = true }
    const interactive = mount(EditSessionDialog, { props: { session: baseSession, projects: [] }, ...mountOptions })
    expect(interactive.find('[data-routine-browser-switch]').exists()).toBe(false)
  })

  it.each([
    [{ outdatedImage: true }, true, false],
    [{ outdatedImage: true, scheduledBrowser: true }, false, false],
    [{ image: 'example.com/own:1' }, false, true],
    [{}, false, false]
  ])('says at the switch what happens to the runtime of %o', async (session, updates, own) => {
    const wrapper = mount(EditSessionDialog, { props: { session: { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *', ...session }, projects: [] }, ...mountOptions })
    if (!session.scheduledBrowser) expect(wrapper.text()).not.toContain('older')
    await wrapper.get('[data-routine-browser-switch]').setValue(true)
    expect(wrapper.find('[data-routine-browser-update]').exists()).toBe(updates)
    expect(wrapper.find('[data-routine-browser-image]').exists()).toBe(own)
  })

  it('lets the owner switch the browser on for a Cursor routine', async () => {
    const wrapper = mount(EditSessionDialog, { props: { session: { ...baseSession, agent: 'Cursor', mode: 'Scheduled', schedule: '0 6 * * *' }, projects: [] }, ...mountOptions })
    const box = wrapper.get('[data-routine-browser-switch]')
    expect(box.element.disabled).toBe(false)
    await box.setValue(true)
    expect(wrapper.get('[data-routine-browser-approve]').text()).toContain('list of allowed tools')
  })

  it('shows a scheduled session’s task editable and sends it only when changed (#724)', async () => {
    const wrapper = mount(EditSessionDialog, {
      props: { session: { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *', prompt: 'Summarise the night' }, projects: [] },
      ...mountOptions
    })
    const field = wrapper.get('[data-edit-task]')
    expect(field.element.value).toBe('Summarise the night')
    expect(field.attributes('readonly')).toBeUndefined()
    expect(wrapper.get('[data-edit-task-hint]').text()).toBe('Applies from the next scheduled run; a run in progress keeps its task.')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[0][1]).not.toHaveProperty('prompt')

    await field.setValue('   ')
    expect(wrapper.get('[data-submit]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-edit-task-hint]').text()).toBe('A scheduled session needs a task.')

    await field.setValue('Summarise the week')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[1][1]).toMatchObject({ prompt: 'Summarise the week' })
  })

  it('does not send back a task that changed elsewhere while the dialog was open (#728)', async () => {
    const session = { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *', prompt: 'Task A' }
    const wrapper = mount(EditSessionDialog, { props: { session, projects: [] }, ...mountOptions })
    // The app's periodic refresh: same id, new task from another tab or an MCP client.
    await wrapper.setProps({ session: { ...session, prompt: 'Task B' } })
    expect(wrapper.get('[data-edit-task]').element.value).toBe('Task B')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[0][1]).not.toHaveProperty('prompt')
    expect(wrapper.find('[data-edit-task-conflict]').exists()).toBe(false)
  })

  it('holds a rejected task until the new baseline is accepted', async () => {
    const session = { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *', prompt: 'Task A' }
    const wrapper = mount(EditSessionDialog, { props: { session, projects: [] }, ...mountOptions })
    mocks.api.updateSession.mockRejectedValueOnce({ status: 409 })
    mocks.api.getSession.mockResolvedValueOnce({ prompt: 'Task B' })
    await wrapper.get('[data-edit-task]').setValue('Mine')
    await wrapper.get('[data-submit]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-edit-task-conflict]').attributes('role')).toBe('alert')
    await wrapper.get('[data-edit-task-keep]').trigger('click')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[1][1]).toMatchObject({ prompt: 'Mine', expectedPrompt: 'Task B' })
  })

  it('asks before overwriting a task changed elsewhere while it was being edited (#728)', async () => {
    const session = { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *', prompt: 'Task A' }
    const wrapper = mount(EditSessionDialog, { props: { session, projects: [] }, ...mountOptions })
    await wrapper.get('[data-edit-task]').setValue('Mine')
    await wrapper.setProps({ session: { ...session, prompt: 'Task B' } })
    expect(wrapper.get('[data-edit-task]').element.value).toBe('Mine')
    expect(wrapper.get('[data-edit-task-conflict]').attributes('role')).toBe('alert')
    expect(wrapper.get('[data-submit]').attributes('disabled')).toBeDefined()

    await wrapper.get('[data-edit-task-keep]').trigger('click')
    expect(wrapper.find('[data-edit-task-conflict]').exists()).toBe(false)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[0][1]).toMatchObject({ prompt: 'Mine' })

    await wrapper.setProps({ session: { ...session, prompt: 'Task C' } })
    await wrapper.get('[data-edit-task-take]').trigger('click')
    expect(wrapper.get('[data-edit-task]').element.value).toBe('Task C')
    expect(wrapper.find('[data-edit-task-conflict]').exists()).toBe(false)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[1][1]).not.toHaveProperty('prompt')
  })

  it('shows no task field when editing an interactive session', () => {
    const wrapper = mount(EditSessionDialog, { props: { session: { ...baseSession, mode: 'Interactive', prompt: 'hello' }, projects: [] }, ...mountOptions })
    expect(wrapper.find('[data-edit-task]').exists()).toBe(false)
  })

  it.each(['high', null])('requests a best-effort copy and reports a dropped level (%s)', async modelEffort => {
    resetToasts()
    mocks.api.duplicateSession.mockResolvedValueOnce({ id: 'copy', modelEffort })
    const wrapper = mount(DuplicateSessionDialog, {
      props: { session: { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *', modelName: 'opus', modelEffort: 'high' }, projects: [] }
    })
    await flushPromises()
    expect(wrapper.get('[data-model-input]').element.value).toBe('opus')
    await wrapper.get('[data-submit]').trigger('click')
    await flushPromises()
    const request = mocks.api.duplicateSession.mock.calls[0][1]
    expect(request).toMatchObject({ modelName: 'opus', copyModelEffort: true })
    expect(request.modelEffort).toBeUndefined()
    expect(toasts.some(item => item.text.includes('default thinking level'))).toBe(!modelEffort)
    resetToasts()
    wrapper.unmount()
  })

  it('prefills a duplicate’s task as an editable field and requires it for an unattended copy (#724)', async () => {
    const wrapper = mount(DuplicateSessionDialog, {
      props: { session: { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *', prompt: 'Summarise the night' }, projects: [] }
    })
    const field = wrapper.get('[data-duplicate-task]')
    expect(field.element.value).toBe('Summarise the night')
    await field.setValue('')
    expect(wrapper.get('[data-submit]').attributes('disabled')).toBeDefined()
    expect(wrapper.find('[data-duplicate-task-missing]').exists()).toBe(true)
    await field.setValue('Summarise the week')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.duplicateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ prompt: 'Summarise the week' }))
  })

  it('says what each kind of copy does with its task and links the hint to the field (#728)', async () => {
    const scheduled = mount(DuplicateSessionDialog, { props: { session: { ...baseSession, mode: 'Scheduled', schedule: '0 6 * * *',
      timeZone: 'Etc/UTC', nextRunAt: '2026-12-23T06:00:00Z', prompt: 'x' }, projects: [] } })
    expect(scheduled.get('[data-duplicate-task]').attributes('aria-describedby')).toBe(scheduled.get('[data-duplicate-task-hint]').attributes('id'))
    expect(scheduled.get('[data-duplicate-task-hint]').text()).toMatch(/^The copy is a second recurring session: it runs this task on the same schedule, next /)
    expect(mount(DuplicateSessionDialog, { props: { session: baseSession, projects: [] } }).get('[data-duplicate-task-hint]').text())
      .toBe('The copy starts working on this task as soon as you duplicate.')
    expect(mount(DuplicateSessionDialog, { props: { session: { ...baseSession, mode: 'Interactive' }, projects: [] } }).get('[data-duplicate-task-hint]').text())
      .toBe('Sent as the first message when the copy starts; leave empty for none.')
    const empty = mount(DuplicateSessionDialog, { props: { session: { ...baseSession, prompt: '' }, projects: [] } })
    expect(empty.get('[data-duplicate-task-hint]').text()).toBe('The copy needs a task: it runs without anyone there to ask.')
  })

  it('lets an interactive duplicate drop its first message', async () => {
    const wrapper = mount(DuplicateSessionDialog, { props: { session: { ...baseSession, mode: 'Interactive', prompt: 'hello' }, projects: [] } })
    await wrapper.get('[data-duplicate-task]').setValue('')
    expect(wrapper.get('[data-submit]').attributes('disabled')).toBeUndefined()
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.duplicateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ prompt: '' }))
  })

  it('carries the system prompt into a duplicate and lets it be edited first', async () => {
    const wrapper = mount(DuplicateSessionDialog, {
      props: { session: { ...baseSession, systemPrompt: 'be terse' }, projects: [] }
    })
    expect(wrapper.get('[data-system-prompt]').element.value).toBe('be terse')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.duplicateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ systemPrompt: 'be terse' }))

    mocks.api.duplicateSession.mockClear()
    await wrapper.get('[data-system-prompt]').setValue('new rules')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.duplicateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ systemPrompt: 'new rules' }))
  })

  it('shows non-blocking Interactive subscription login guidance and automation readiness', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({})
    const interactive = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    expect(interactive.get('[data-readiness]').text()).toContain('start now and sign in')
    expect(interactive.get('[data-submit]').attributes('disabled')).toBeUndefined()

    mocks.api.getCredentialStatus.mockResolvedValue({ openAiApiKey: true })
    const autonomous = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await autonomous.get('[data-agent-option="Codex"]').trigger('click')
    await autonomous.get('[data-auth-option="ApiKey"]').trigger('click')
    await autonomous.get('[data-autonomous]').setValue(true)
    await flushPromises()
    expect(autonomous.get('[data-readiness]').text()).toContain('OpenAI API key is stored')
  })

  it('selects the API key when only a key is stored, says that it costs, and leaves the choice of the person alone', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({ claudeSubscription: false, codexSubscription: false, openclawSubscription: false, anthropicApiKey: true })
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    const chosen = () => wrapper.get('[data-auth-option][aria-pressed="true"]').attributes('data-auth-option')
    const pick = async selector => { await wrapper.get(selector).trigger('click'); await flushPromises() }
    await flushPromises()
    expect(chosen()).toBe('ApiKey')
    expect(wrapper.get('[data-summary="agent"]').text()).toBe('Claude, API key, charged per use')
    // Untouched, the next agent decides again: no OpenAI key is stored.
    await pick('[data-agent-option="Codex"]')
    expect(chosen()).toBe('Subscription')
    await pick('[data-agent-option="Claude"]')
    expect(chosen()).toBe('ApiKey')
    // An own endpoint that the next agent cannot use is no choice any more.
    await pick('[data-auth-option="CustomEndpoint"]')
    await pick('[data-agent-option="OpenClaw"]')
    expect(chosen()).toBe('ApiKey')
    await pick('[data-agent-option="Claude"]')
    await pick('[data-auth-option="Subscription"]')
    await pick('[data-agent-option="Codex"]')
    await pick('[data-agent-option="Claude"]')
    expect(chosen()).toBe('Subscription')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.lastCall[0].authMode).toBe('Subscription')
  })

  const keyOnly = { claudeSubscription: false, anthropicApiKey: true }, both = { claudeSubscription: true, anthropicApiKey: true }
  const two = { Claude: [{ id: 'one', label: 'One', isDefault: true }, { id: 'two', label: 'Two' }] }
  const late = () => { let release; return [new Promise(resolve => { release = resolve }), value => release(value)] }
  const resume = async () => { window.dispatchEvent(new Event('online')); await new Promise(r => setTimeout(r, 300)); await flushPromises() }
  const sent = async wrapper => { await wrapper.get('[data-submit]').trigger('click'); return mocks.api.createSession.mock.lastCall[0] }

  it('does not let a slow, older answer change the billing', async () => {
    const [slow, release] = late()
    mocks.api.getCredentialStatus.mockReturnValueOnce(slow).mockResolvedValue(both)
    mocks.api.listProviderAccounts = vi.fn().mockResolvedValueOnce({ Claude: [] }).mockResolvedValue(two)
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await resume()
    await wrapper.get('[data-account-select]').setValue('two')
    release(keyOnly)
    await flushPromises()
    expect(wrapper.get('[data-summary="agent"]').text()).toContain('subscription')
    expect(await sent(wrapper)).toMatchObject({ authMode: 'Subscription', credentialId: 'two' })
    wrapper.unmount()
  })
  it('does not let it win over an untouched page either', async () => {
    const [slow, release] = late()
    mocks.api.getCredentialStatus.mockReturnValueOnce(slow).mockResolvedValue(both)
    mocks.api.listProviderAccounts = vi.fn().mockResolvedValue({})
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await resume()
    release(keyOnly)
    await flushPromises()
    expect((await sent(wrapper)).authMode).toBe('Subscription')
    wrapper.unmount()
  })

  describe('while the project of the task is being created', () => {
    const start = async allowed => {
      const [slow, release] = late()
      mocks.api.createProject = vi.fn().mockReturnValue(slow)
      mocks.api.listProviderAccounts = vi.fn().mockResolvedValue({ Codex: [{ id: 'one', label: 'One' }] })
      mocks.api.getCredentialStatus.mockResolvedValue({ claudeSubscription: false, anthropicApiKey: true, codexSubscription: true, openAiApiKey: true })
      if (allowed) mocks.api.getAllowedAgents.mockReturnValue(allowed)
      const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
      await flushPromises()
      await wrapper.get('select[aria-label="Project"]').setValue('__new__')
      await wrapper.get('#new-project-name').setValue('Project')
      expect(wrapper.get('[data-summary="agent"]').text()).toBe('Claude, API key, charged per use')
      expect(wrapper.get('[data-new-fields]').element.inert).toBeFalsy()
      await wrapper.get('[data-submit]').trigger('click')
      expect(mocks.api.createProject).toHaveBeenCalledOnce()
      return [wrapper, async () => { release({ id: 'project', name: 'Project' }); await flushPromises() }]
    }

    it('starts what stood next to the button, whatever is changed meanwhile', async () => {
      const [wrapper, created] = await start()
      expect(wrapper.get('[data-new-fields]').element.inert).toBe(true)
      expect(wrapper.get('[data-new-fields]').element.contains(wrapper.get('[data-new-cancel]').element)).toBe(false)
      await wrapper.get('[data-agent-option="Codex"]').trigger('click')
      await wrapper.get('[data-new-task]').setValue('something else')
      await created()
      expect(mocks.api.createSession).toHaveBeenCalledOnce()
      expect(mocks.api.createSession.mock.lastCall[0]).toMatchObject({ agent: 'Claude', authMode: 'ApiKey', projectId: 'project', prompt: null })
      wrapper.unmount()
    })

    it('starts nothing when a late list does not allow that agent, and says so', async () => {
      const [allowed, allow] = late()
      const [wrapper, created] = await start(allowed)
      allow({ agents: ['Codex'] })
      await flushPromises()
      expect(wrapper.get('[data-summary="agent"]').text()).toContain('Claude')
      await created()
      expect(mocks.api.createSession).not.toHaveBeenCalled()
      expect(wrapper.get('[data-new-error]').text()).toBe('Claude is not available on this hub, so nothing was started. Codex is selected now. Check the agent and the billing, then start again.')
      expect(wrapper.get('[data-summary="agent"]').text()).toContain('Codex, subscription')
      expect(wrapper.get('[data-new-fields]').element.inert).toBe(false)
      await wrapper.get('[data-submit]').trigger('click')
      await flushPromises()
      expect(mocks.api.createProject).toHaveBeenCalledOnce()
      expect(mocks.api.createSession.mock.lastCall[0]).toMatchObject({ agent: 'Codex', authMode: 'Subscription', projectId: 'project' })
      wrapper.unmount()
    })

    it('goes on when a late list allows that agent', async () => {
      const [allowed, allow] = late()
      const [wrapper, created] = await start(allowed)
      allow({ agents: ['Codex', 'Claude'] })
      await created()
      expect(mocks.api.createSession.mock.lastCall[0]).toMatchObject({ agent: 'Claude', authMode: 'ApiKey' })
      wrapper.unmount()
    })
  })

  it('takes a chosen account as a choice of the billing', async () => {
    mocks.api.getCredentialStatus.mockResolvedValueOnce(both).mockResolvedValue(keyOnly)
    mocks.api.listProviderAccounts = vi.fn().mockResolvedValue(two)
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    await wrapper.get('[data-account-select]').setValue('two')
    // Even when the login is reported as gone: the person is told, not moved to the key.
    mocks.api.listProviderAccounts.mockResolvedValue({ Claude: [], Codex: [] })
    await resume()
    expect(wrapper.get('[data-summary="agent"]').text()).toContain('subscription')
    expect((await sent(wrapper)).authMode).toBe('Subscription')
    wrapper.unmount()
    delete mocks.api.listProviderAccounts
  })

  it('keeps the subscription while the hub does not say whether a login is stored', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({ anthropicApiKey: true })
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    expect((await sent(wrapper)).authMode).toBe('Subscription')
  })

  it('says once why a routine cannot start, and starts with the only key there is', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({})
    const wrapper = mount(NewSessionDialog, { props: { projects: [], initialMode: 'Scheduled' }, ...mountOptions })
    await flushPromises()
    expect(wrapper.text().split('subscription login is stored')).toHaveLength(2)
    expect(wrapper.get('[data-new-unattended-login]').text()).toContain('This routine cannot start with the billing chosen here.')
    mocks.api.getCredentialStatus.mockResolvedValue({ claudeSubscription: false, codexSubscription: false, openclawSubscription: false, anthropicApiKey: true })
    const keyed = mount(NewSessionDialog, { props: { projects: [], initialMode: 'Scheduled' }, ...mountOptions })
    await flushPromises()
    expect(keyed.find('[data-new-unattended-login]').exists()).toBe(false)
  })

  it('refuses an unattended session without a stored login before the request, and names a saved source that would work (#700)', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({ claudeSubscription: false, codexSubscription: false, openclawSubscription: false, anthropicApiKey: true })
    const wrapper = mount(NewSessionDialog, { props: { projects: [], initialMode: 'Scheduled' }, ...mountOptions })
    await flushPromises()
    await wrapper.get('[data-auth-option="Subscription"]').trigger('click')
    expect(wrapper.get('[data-new-unattended-login]').text()).toContain('Your saved API key would work')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession).not.toHaveBeenCalled()
    // Switching the billing stays the person's choice; with the key chosen it goes through.
    await wrapper.get('[data-auth-option="ApiKey"]').trigger('click')
    expect(wrapper.find('[data-new-unattended-login]').exists()).toBe(false)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession).toHaveBeenCalledOnce()
    // Interactive is never refused: the sign-in happens inside the session.
    mocks.api.createSession.mockClear()
    mocks.api.getCredentialStatus.mockResolvedValue({})
    const interactive = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    await interactive.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession).toHaveBeenCalledOnce()
  })
})

describe('OpenAI credentials', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.getCredentialStatus.mockResolvedValue({ openAiApiKey: true })
    mocks.api.storeCredentials.mockResolvedValue(null)
  })

  it('renders a write-only password field and clears the stored OpenAI key without readback', async () => {
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    const input = wrapper.get('[data-credential="openAiApiKey"]')
    expect(input.attributes('type')).toBe('password')
    expect(input.element.value).toBe('')
    expect(wrapper.text()).not.toContain('sk-secret')
    await wrapper.get('[data-clear="openAiApiKey"]').trigger('click')
    await wrapper.get('[data-save-credentials]').trigger('click')
    expect(mocks.api.storeCredentials).toHaveBeenCalledWith({ clear: ['openAiApiKey'] })
  })
})

describe('Git credentials', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.getCredentialStatus.mockResolvedValue({
      sshPrivateKey: true, gitKnownHosts: true, gitUserName: true, gitUserEmail: true
    })
    mocks.api.storeCredentials.mockResolvedValue(null)
  })

  it('removes a stored SSH key via the clear control', async () => {
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    const chip = wrapper.get('[data-clear="sshPrivateKey"]')
    expect(chip.text()).toContain('stored')
    await chip.trigger('click')
    expect(wrapper.get('[data-clear="sshPrivateKey"]').text()).toContain('remove')
    await wrapper.get('[data-save-credentials]').trigger('click')
    expect(mocks.api.storeCredentials).toHaveBeenCalledWith({ clear: ['sshPrivateKey'] })
  })

  it('offers a clear control for every stored git credential', async () => {
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    for (const field of ['sshPrivateKey', 'gitKnownHosts', 'gitUserName', 'gitUserEmail'])
      expect(wrapper.find(`[data-clear="${field}"]`).exists()).toBe(true)
  })

  it('toggling the clear control twice keeps the stored key', async () => {
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    await wrapper.get('[data-clear="sshPrivateKey"]').trigger('click')
    await wrapper.get('[data-clear="sshPrivateKey"]').trigger('click')
    await wrapper.get('[data-save-credentials]').trigger('click')
    expect(mocks.api.storeCredentials).toHaveBeenCalledWith({})
  })

  it('groups the page into git, API key and provider login cards with labelled inputs', async () => {
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    expect(wrapper.find('[data-card="git"]').exists()).toBe(true)
    expect(wrapper.find('[data-card="api-keys"]').exists()).toBe(true)
    expect(wrapper.find('[data-card="logins"]').exists()).toBe(true)
    // Every input is reachable through a label, so nothing is two unlabelled boxes glued together.
    for (const input of wrapper.findAll('input, textarea, select')) {
      const id = input.attributes('id')
      expect(id, `input ${input.attributes('data-credential') || input.attributes('data-git-pat-host') || ''} has an id`).toBeTruthy()
      expect(wrapper.find(`label[for="${id}"]`).exists(), `label for ${id}`).toBe(true)
    }
  })
})

/// Git tokens are a list keyed by host, not fixed per-provider slots: a company GitLab and the
/// public one can both be stored. Each add and remove is applied immediately, not on Save.
describe('Git personal access tokens', () => {
  const two = [
    { id: 'a', kind: 'gitlab', host: 'gitlab.example.com' },
    { id: 'b', kind: 'github', host: 'github.com' }
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.storeCredentials.mockResolvedValue(null)
  })

  it('renders one row per stored token with its kind and host, never a token', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: two })
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    const rows = wrapper.findAll('[data-git-pat]')
    expect(rows).toHaveLength(2)
    expect(rows[0].text()).toContain('GitLab')
    expect(rows[0].text()).toContain('gitlab.example.com')
    expect(rows[1].text()).toContain('GitHub')
    expect(rows[1].text()).toContain('github.com')
    expect(wrapper.find('[data-git-pat-empty]').exists()).toBe(false)
    // There is no password field with a value anywhere in the list.
    expect(wrapper.get('[data-git-pat-token]').element.value).toBe('')
  })

  it('shows an empty state and a disabled Add until host and token are filled in', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({})
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    expect(wrapper.find('[data-git-pat-empty]').exists()).toBe(true)
    expect(wrapper.get('[data-git-pat-add]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-git-pat-host]').setValue('gitlab.example.com')
    expect(wrapper.get('[data-git-pat-add]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-git-pat-token]').setValue('glpat-x')
    expect(wrapper.get('[data-git-pat-add]').attributes('disabled')).toBeUndefined()
  })

  it('posts a new token immediately and re-reads the list', async () => {
    mocks.api.getCredentialStatus
      .mockResolvedValueOnce({ gitPats: [] })
      .mockResolvedValueOnce({ gitPats: [two[1]] })
    mocks.api.addGitPat.mockResolvedValue({ id: 'b', kind: 'github', host: 'github.com' })
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()

    await wrapper.get('[data-git-pat-kind]').setValue('github')
    await wrapper.get('[data-git-pat-host]').setValue(' github.com ')
    await wrapper.get('[data-git-pat-token]').setValue('ghp_secret')
    await wrapper.get('[data-git-pat-add]').trigger('click')
    await flushPromises()

    expect(mocks.api.addGitPat).toHaveBeenCalledWith({ kind: 'github', host: 'github.com', token: 'ghp_secret', expectedId: 'none' })
    expect(wrapper.findAll('[data-git-pat]')).toHaveLength(1)
    // The token field is emptied so it cannot be re-submitted or left on screen.
    expect(wrapper.get('[data-git-pat-token]').element.value).toBe('')
    expect(wrapper.get('[data-git-pat-host]').element.value).toBe('')
    // Not part of the staged Save payload.
    expect(mocks.api.storeCredentials).not.toHaveBeenCalled()
  })

  it('shows the backend validation message inline when adding fails', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: [] })
    mocks.api.addGitPat.mockRejectedValue(new Error('A token needs the host it belongs to'))
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    await wrapper.get('[data-git-pat-host]').setValue('bad host')
    await wrapper.get('[data-git-pat-token]').setValue('glpat-x')
    await wrapper.get('[data-git-pat-add]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-git-pat-error]').text()).toContain('needs the host')
    // The input keeps what the user typed so they can fix it.
    expect(wrapper.get('[data-git-pat-host]').element.value).toBe('bad host')
  })

  it('removes a token only after an inline confirmation, without a popup', async () => {
    mocks.api.getCredentialStatus
      .mockResolvedValueOnce({ gitPats: two })
      .mockResolvedValueOnce({ gitPats: [two[1]] })
    mocks.api.deleteGitPat.mockResolvedValue(null)
    // happy-dom 20 ships no confirm(); the spy still has to prove the dialog never calls one.
    if (typeof window.confirm !== 'function') window.confirm = () => true
    const confirmSpy = vi.spyOn(window, 'confirm')
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()

    const remove = wrapper.get('[data-git-pat="gitlab.example.com"] [data-git-pat-remove]')
    await remove.trigger('click')
    expect(mocks.api.deleteGitPat).not.toHaveBeenCalled()
    expect(wrapper.get('[data-git-pat="gitlab.example.com"] [data-git-pat-remove]').text()).toContain('Really remove')
    expect(wrapper.find('[data-git-pat="gitlab.example.com"] [data-git-pat-keep]').exists()).toBe(true)

    await wrapper.get('[data-git-pat="gitlab.example.com"] [data-git-pat-remove]').trigger('click')
    await flushPromises()

    expect(confirmSpy).not.toHaveBeenCalled()
    expect(mocks.api.deleteGitPat).toHaveBeenCalledWith('a')
    expect(wrapper.findAll('[data-git-pat]')).toHaveLength(1)
    expect(wrapper.find('[data-git-pat="gitlab.example.com"]').exists()).toBe(false)
    confirmSpy.mockRestore()
  })

  it('Keep disarms the pending removal', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: two })
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    await wrapper.get('[data-git-pat="github.com"] [data-git-pat-remove]').trigger('click')
    await wrapper.get('[data-git-pat="github.com"] [data-git-pat-keep]').trigger('click')
    expect(wrapper.get('[data-git-pat="github.com"] [data-git-pat-remove]').text()).toBe('Remove')
    expect(wrapper.find('[data-git-pat-keep]').exists()).toBe(false)
    expect(mocks.api.deleteGitPat).not.toHaveBeenCalled()
  })
})


/// Several tokens for one host (issue #132): told apart by label, one marked default.
describe('Git tokens sharing a host', () => {
  const sameHost = [
    { id: 'p', kind: 'gitlab', host: 'gitlab.example.com', label: 'personal', isDefault: true },
    { id: 'g', kind: 'gitlab', host: 'gitlab.example.com', label: 'group: platform', isDefault: false,
      authorName: 'Platform Bot', authorEmail: 'platform-bot@example.com' },
    { id: 'h', kind: 'github', host: 'github.com', isDefault: true }
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.getCredentialStatus.mockReset()
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: sameHost })
    mocks.api.createSession.mockResolvedValue({ id: 'new' })
    mocks.api.getAllowedAgents.mockResolvedValue({ agents: ['Claude'] })
  })

  it('lists label, default and author, and offers "Make default" only where it changes something', async () => {
    mocks.api.addGitPat.mockResolvedValue({})
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()

    const group = wrapper.get('[data-git-pat-id="g"]')
    expect(group.get('[data-git-pat-label]').text()).toBe('group: platform')
    expect(group.get('[data-git-pat-author]').text()).toBe('commits as Platform Bot <platform-bot@example.com>')
    expect(wrapper.get('[data-git-pat-id="p"] [data-git-pat-default]').text()).toBe('default')
    // Alone on its host, a token has no default to speak of.
    expect(wrapper.find('[data-git-pat-id="h"] [data-git-pat-default]').exists()).toBe(false)
    expect(wrapper.find('[data-git-pat-id="h"] [data-git-pat-make-default]').exists()).toBe(false)
    expect(wrapper.find('[data-git-pat-id="p"] [data-git-pat-make-default]').exists()).toBe(false)

    await group.get('[data-git-pat-make-default]').trigger('click')
    await flushPromises()
    expect(mocks.api.addGitPat).toHaveBeenCalledWith({ id: 'g', default: true, expectedId: 'g' })
  })

  it('adds a labelled token with its author, and leaves empty optional fields out', async () => {
    mocks.api.addGitPat.mockResolvedValue({})
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    await wrapper.get('[data-git-pat-host]').setValue('gitlab.example.com')
    await wrapper.get('[data-git-pat-token]').setValue('glpat-bot')
    await wrapper.get('[data-git-pat-label-input]').setValue(' project bot ')
    await wrapper.get('[data-git-pat-author-email]').setValue('bot@example.com')
    await wrapper.get('[data-git-pat-add]').trigger('click')
    await flushPromises()
    expect(mocks.api.addGitPat).toHaveBeenCalledWith({
      kind: 'gitlab', host: 'gitlab.example.com', token: 'glpat-bot', label: 'project bot', authorEmail: 'bot@example.com', expectedId: 'none'
    })
  })

  const refusal = () => Object.assign(new Error('409 {"title":"Stored credentials changed"}'), { status: 409 })
  const bot = { id: 'b', kind: 'gitlab', host: 'gitlab.example.com', label: 'Project bot' }
  it.each([
    ['stored', sameHost, [...sameHost, bot], 'A token for gitlab.example.com with the label “project bot” has been stored in the meantime'],
    ['removed', [...sameHost, bot], sameHost, 'has been removed in the meantime'],
    ['left alone', sameHost, sameHost, 'changed at the same moment, so the token was not stored']
  ])('explains a refused token, keeps the input and can be sent again: it was %s', async (_, before, after, text) => {
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: before })
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    mocks.api.addGitPat.mockReset()
    mocks.api.addGitPat.mockImplementationOnce(async () => { mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: after }); throw refusal() })
    await wrapper.get('[data-git-pat-host]').setValue('gitlab.example.com')
    await wrapper.get('[data-git-pat-token]').setValue('glpat-bot')
    await wrapper.get('[data-git-pat-label-input]').setValue('project bot')
    await wrapper.get('[data-git-pat-add]').trigger('click')
    await flushPromises()
    const error = wrapper.get('[data-git-pat-error]')
    expect(error.text()).toContain(text)
    expect(error.text()).not.toMatch(/409|[{}]|glpat-bot/)
    expect(wrapper.findAll('[data-git-pat]')).toHaveLength(after.length)
    expect(wrapper.get('[data-git-pat-token]').element.value).toBe('glpat-bot')
    expect(wrapper.get('[data-git-pat-label-input]').element.value).toBe('project bot')
    mocks.api.addGitPat.mockResolvedValue({})
    await wrapper.get('[data-git-pat-add]').trigger('click')
    await flushPromises()
    const id = list => list.includes(bot) ? 'b' : 'none'
    expect(mocks.api.addGitPat.mock.calls.map(([sent]) => sent.expectedId)).toEqual([id(before), id(after)])
  })

  it('says before saving that a token is replaced and keeps its kind', async () => {
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    await wrapper.get('[data-git-pat-kind]').setValue('forgejo')
    await wrapper.get('[data-git-pat-host]').setValue('GitLab.example.com')
    expect(wrapper.find('[data-git-pat-replaces]').exists()).toBe(false)
    await wrapper.get('[data-git-pat-label-input]').setValue('Personal')
    expect(wrapper.get('[data-git-pat-replaces]').text())
      .toBe('A GitLab token for gitlab.example.com with the label “personal” is stored. The new one replaces it and the kind stays the same.')
  })

  it('says that a token was removed before it could become the default', async () => {
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    mocks.api.addGitPat.mockImplementationOnce(async () => { mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: [sameHost[0]] }); throw refusal() })
    await wrapper.get('[data-git-pat-id="g"] [data-git-pat-make-default]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-git-pat-error]').text()).toBe('This token for gitlab.example.com has been removed in the meantime.')
    expect(wrapper.find('[data-git-pat-id="g"]').exists()).toBe(false)
  })

  it('offers one choice per host in a new session, starting on the default', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    const select = wrapper.get('[data-git-pat-host="gitlab.example.com"]')
    expect(select.element.value).toBe('p')
    expect(select.text()).toContain('personal (default)')
    expect(select.text()).toContain('group: platform')
    expect(wrapper.get('[data-git-pat-option="h"]').element.checked).toBe(true)

    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0].gitPatIds).toBeNull()

    await select.setValue('g')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[1][0].gitPatIds).toEqual(['g', 'h'])

    await select.setValue('')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[2][0].gitPatIds).toEqual(['h'])
  })
})
/// A session chooses which stored git tokens it is built with (docs/credential-scopes.md). The
/// picker appears from the first stored token; every token ticked means "all, as before".
describe('Git token selection per session', () => {
  const two = [
    { id: 'a', kind: 'gitlab', host: 'gitlab.example.com' },
    { id: 'b', kind: 'github', host: 'github.com' }
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    // Reset, not clear: an earlier block may have queued a mockResolvedValueOnce it never consumed.
    mocks.api.getCredentialStatus.mockReset()
    mocks.api.getCredentialStatus.mockResolvedValue({ gitPats: two })
    mocks.api.createSession.mockResolvedValue({ id: 'new' })
    mocks.api.updateSession.mockResolvedValue({ id: 's1' })
    mocks.api.duplicateSession.mockResolvedValue({ id: 'copy' })
    mocks.api.getAllowedAgents.mockResolvedValue({ agents: ['Claude'] })
  })

  it('lists every stored token ticked and sends null (= all) when left alone', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    const boxes = wrapper.findAll('[data-git-pat-option]')
    expect(boxes).toHaveLength(2)
    expect(boxes.every(box => box.element.checked)).toBe(true)
    expect(wrapper.get('[data-git-pat-picker]').text()).toContain('gitlab.example.com')
    expect(wrapper.get('[data-git-pat-picker]').text()).toContain('GitHub')
    expect(wrapper.get('[data-git-pat-hint]').text()).toContain('next start or resume')
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0].gitPatIds).toBeNull()
  })

  it('sends the ticked ids once one is unticked, and an empty list when none is', async () => {
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    await wrapper.get('[data-git-pat-option="a"]').setValue(false)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0].gitPatIds).toEqual(['b'])

    await wrapper.get('[data-git-pat-option="b"]').setValue(false)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[1][0].gitPatIds).toEqual([])
  })

  it('is absent when no token is stored, and then sends nothing about tokens', async () => {
    mocks.api.getCredentialStatus.mockResolvedValue({})
    const wrapper = mount(NewSessionDialog, { props: { projects: [] }, ...mountOptions })
    await flushPromises()
    expect(wrapper.find('[data-git-pat-picker]').exists()).toBe(false)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.createSession.mock.calls[0][0].gitPatIds).toBeNull()
  })

  it('prefills a restricted session on edit and sends only a change, with "*" to go back to all', async () => {
    const session = { ...baseSession, mode: 'Interactive', gitPatIds: ['b'] }
    const wrapper = mount(EditSessionDialog, { props: { session, projects: [] }, ...mountOptions })
    await flushPromises()
    expect(wrapper.get('[data-git-pat-option="a"]').element.checked).toBe(false)
    expect(wrapper.get('[data-git-pat-option="b"]').element.checked).toBe(true)

    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[0][1]).not.toHaveProperty('gitPatIds')

    await wrapper.get('[data-git-pat-option="a"]').setValue(true)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[1][1].gitPatIds).toEqual(['*'])

    await wrapper.get('[data-git-pat-option="a"]').setValue(false)
    await wrapper.get('[data-git-pat-option="b"]').setValue(false)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[2][1].gitPatIds).toEqual([])
  })

  it('does not restrict an unrestricted session on an untouched save', async () => {
    const session = { ...baseSession, mode: 'Interactive', gitPatIds: null }
    const wrapper = mount(EditSessionDialog, { props: { session, projects: [] }, ...mountOptions })
    await flushPromises()
    expect(wrapper.findAll('[data-git-pat-option]').every(box => box.element.checked)).toBe(true)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.updateSession.mock.calls[0][1]).not.toHaveProperty('gitPatIds')
    // A scheduled session never sends it: the backend rejects runtime fields there.
    const scheduled = mount(EditSessionDialog, { props: { session: { ...session, mode: 'Scheduled' }, projects: [] }, ...mountOptions })
    await flushPromises()
    expect(scheduled.find('[data-git-pat-picker]').exists()).toBe(false)
  })

  it('carries the source selection into a duplicate and lets it be changed', async () => {
    const session = { ...baseSession, gitPatIds: ['a'] }
    const wrapper = mount(DuplicateSessionDialog, { props: { session, projects: [] } })
    await flushPromises()
    expect(wrapper.get('[data-git-pat-option="a"]').element.checked).toBe(true)
    expect(wrapper.get('[data-git-pat-option="b"]').element.checked).toBe(false)
    await wrapper.get('[data-submit]').trigger('click')
    // Unchanged: omitted, so the backend copies the source's selection.
    expect(mocks.api.duplicateSession.mock.calls[0][1]).not.toHaveProperty('gitPatIds')

    await wrapper.get('[data-git-pat-option="a"]').setValue(false)
    await wrapper.get('[data-submit]').trigger('click')
    expect(mocks.api.duplicateSession.mock.calls[1][1].gitPatIds).toEqual([])
  })
})

describe('Cursor credentials', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.getCredentialStatus.mockResolvedValue({ cursorApiKey: true, cursorSubscription: true })
    mocks.api.storeCredentials.mockResolvedValue(null)
  })

  it('clears Cursor API key without reading it back', async () => {
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    const input = wrapper.get('[data-credential="cursorApiKey"]')
    expect(input.attributes('type')).toBe('password')
    expect(input.element.value).toBe('')
    expect(wrapper.find('[data-credential-status="cursorApiKey"]').exists()).toBe(true)
    expect(wrapper.find('[data-credential-status="cursorSubscription"]').exists()).toBe(true)
    await wrapper.get('[data-clear="cursorApiKey"]').trigger('click')
    await wrapper.get('[data-save-credentials]').trigger('click')
    expect(mocks.api.storeCredentials).toHaveBeenCalledWith({ clear: ['cursorApiKey'] })
  })
})

describe('OpenCode credentials', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.getCredentialStatus.mockResolvedValue({ openCodeApiKey: true, opencodeSubscription: true })
    mocks.api.storeCredentials.mockResolvedValue(null)
  })

  it('stores and clears the OpenCode API key without reading it back', async () => {
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    const input = wrapper.get('[data-credential="openCodeApiKey"]')
    expect(input.attributes('type')).toBe('password')
    expect(input.element.value).toBe('')
    expect(wrapper.get('[data-credential-hint="openCodeApiKey"]').text()).toContain('OpenCode Go')
    expect(wrapper.find('[data-credential-status="opencodeSubscription"]').exists()).toBe(true)
    expect(wrapper.find('[data-remove-subscription="OpenCode"]').exists()).toBe(true)
    await wrapper.get('[data-clear="openCodeApiKey"]').trigger('click')
    await wrapper.get('[data-save-credentials]').trigger('click')
    expect(mocks.api.storeCredentials).toHaveBeenCalledWith({ clear: ['openCodeApiKey'] })
  })
})

describe('OpenClaw credentials', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.getCredentialStatus.mockResolvedValue({ openclawSubscription: true })
    mocks.api.storeCredentials.mockResolvedValue(null)
  })

  it('shows OpenClaw subscription status without a dedicated API key field', async () => {
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    expect(wrapper.find('[data-credential-status="openclawSubscription"]').exists()).toBe(true)
    expect(wrapper.find('[data-credential-status="openclawSubscription"]').text()).toContain('OpenClaw subscription')
    expect(wrapper.find('[data-credential="openclawApiKey"]').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/OpenClaw API key/i)
  })

  /// A subscription login is never typed in here — a runtime captured it from a session and
  /// uploaded it — so removing it is the one action the dialog can offer for it.
  it('removes a stored subscription login immediately and refreshes what is stored', async () => {
    mocks.api.deleteSubscriptionCredential.mockResolvedValue(null)
    mocks.api.getCredentialStatus
      .mockResolvedValueOnce({ openclawSubscription: true })
      .mockResolvedValueOnce({ openclawSubscription: false })
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()

    await wrapper.get('[data-remove-subscription="OpenClaw"]').trigger('click')
    await flushPromises()

    expect(mocks.api.deleteSubscriptionCredential).toHaveBeenCalledWith('OpenClaw')
    // Re-read rather than assumed: the delete is immediate, so the dialog must not keep
    // claiming a login is stored.
    expect(wrapper.find('[data-remove-subscription="OpenClaw"]').exists()).toBe(false)
    // Unlike the API key fields, this is not staged for save.
    expect(mocks.api.storeCredentials).not.toHaveBeenCalled()
  })

  it('keeps the login visible and reports why when the removal fails', async () => {
    mocks.api.deleteSubscriptionCredential.mockRejectedValue(new Error('backend said no'))
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()

    await wrapper.get('[data-remove-subscription="OpenClaw"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-remove-subscription="OpenClaw"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('backend said no')
  })

  it('notes that Anthropic, OpenAI, and Cursor keys can be reused by OpenClaw', async () => {
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    await flushPromises()
    expect(wrapper.get('[data-credential-hint="anthropicApiKey"]').text()).toContain('OpenClaw')
    expect(wrapper.get('[data-credential-hint="openAiApiKey"]').text()).toContain('OpenClaw')
    expect(wrapper.get('[data-credential-hint="cursorApiKey"]').text()).toContain('OpenClaw')
    expect(wrapper.get('[data-credential-hint="openAiApiKey"]').text()).not.toMatch(/only when a Codex/i)
    expect(wrapper.get('[data-credential-hint="cursorApiKey"]').text()).not.toMatch(/only when a Cursor/i)
  })
})
