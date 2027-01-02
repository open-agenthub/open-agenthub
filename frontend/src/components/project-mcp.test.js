// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({ api: { listSecrets: vi.fn(), mcpServers: vi.fn(), updateProject: vi.fn(), createMcpServer: vi.fn(), deleteProject: vi.fn(), keepProject: vi.fn(), listProjects: vi.fn() } }))
vi.mock('../api.js', () => ({ api: mocks.api }))

import McpSection from './McpSection.vue'
import ProjectMcpNote from './ProjectMcpNote.vue'
import ProjectSettingsDialog from './ProjectSettingsDialog.vue'
import ProjectSidebar from './ProjectSidebar.vue'

const library = [{ id: 'm1', name: 'docs', kind: 'raw' }, { id: 'm2', name: 'tickets', kind: 'raw' }]
const project = { id: 'p1', name: 'Ops', secretsVersion: 's-1', mcpVersion: 'm-1', secretIds: [], mcpServers: [{ id: 'm1', name: 'docs' }, { id: 'gone', name: 'old', problem: 'deleted' }] }

beforeEach(() => {
  mocks.api.listSecrets.mockResolvedValue([])
  mocks.api.mcpServers.mockResolvedValue(library)
  mocks.api.updateProject.mockReset().mockResolvedValue(project)
})
afterEach(() => vi.unstubAllGlobals())

describe('the MCP servers of a project', () => {
  it('says when a change applies, marks a server that is gone, and saves what is ticked', async () => {
    const wrapper = mount(ProjectSettingsDialog, { props: { project } })
    await flushPromises()
    expect(wrapper.get('[data-project-mcp-applies]').text())
      .toBe('Applies to sessions of this project at their next start. Running sessions keep their servers.')
    expect(wrapper.get('[data-project-mcp-problem="deleted"]').text()).toContain('Not added to sessions: deleted')
    await wrapper.get('[data-project-mcp="m2"]').setValue(true)
    await wrapper.get('[data-project-mcp="gone"]').setValue(false)
    await wrapper.get('[data-project-secrets-save]').trigger('click')
    expect(mocks.api.updateProject).toHaveBeenCalledWith('p1', { mcpServerIds: ['m1', 'm2'], mcpVersion: 'm-1' })
  })

  it('says how to cut off access while one is being taken away, and labels a remembered name', async () => {
    const wrapper = mount(ProjectSettingsDialog, { props: { project } })
    await flushPromises()
    expect(wrapper.findAll('[data-last-known-name]')).toHaveLength(1)
    expect(wrapper.find('[data-project-mcp-cut-off]').exists()).toBe(false)
    await wrapper.get('[data-project-mcp="m1"]').setValue(false)
    expect(wrapper.get('[data-project-mcp-cut-off]').text())
      .toBe('Running sessions keep it until they restart. To cut off access at once, change the credential at the provider.')
  })

  it('puts a new server into the library and ticks it, and gives it to the project only on save (#1001)', async () => {
    const created = { id: 'm3', name: 'issues', kind: 'raw' }
    mocks.api.createMcpServer.mockResolvedValue(created)
    const wrapper = mount(ProjectSettingsDialog, { props: { project }, attachTo: document.body })
    await flushPromises()
    await wrapper.get('[data-project-mcp="m2"]').setValue(true)
    await wrapper.get('[data-project-mcp-add]').trigger('click')
    await wrapper.get('[data-mcp-name]').setValue('issues')
    await wrapper.get('[data-mcp-url]').setValue('https://issues.example.com/mcp')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(wrapper.find('[data-mcp-form]').exists()).toBe(false)
    expect(wrapper.emitted('close')).toBeUndefined()
    await wrapper.get('[data-project-mcp-add]').trigger('click')
    await wrapper.get('[data-mcp-name]').setValue('issues')
    await wrapper.get('[data-mcp-url]').setValue('https://issues.example.com/mcp')
    await wrapper.get('[data-mcp-form]').trigger('submit')
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-project-mcp-add]').element)
    expect(wrapper.get('[data-project-mcp="m3"]').element.checked).toBe(true)
    expect(wrapper.get('[data-project-mcp="m2"]').element.checked).toBe(true)
    expect(wrapper.get('[data-project-changed]').text()).toContain('Save to give it to the project')
    expect(mocks.api.updateProject).not.toHaveBeenCalled()
    await wrapper.get('[data-project-secrets-save]').trigger('click')
    expect(mocks.api.updateProject).toHaveBeenCalledWith('p1', { mcpServerIds: ['m1', 'gone', 'm2', 'm3'], mcpVersion: 'm-1' })
    wrapper.unmount()
  })

  it('sends only what was changed, and nothing when that is nothing', async () => {
    mocks.api.listSecrets.mockResolvedValue([{ id: 's1', name: 'TOKEN', delivery: 'env' }])
    const wrapper = mount(ProjectSettingsDialog, { props: { project } })
    await flushPromises()
    await wrapper.get('[data-project-secret="s1"] [data-grant-level="project"]').trigger('click')
    await wrapper.get('[data-project-mcp="m2"]').setValue(true)
    await wrapper.get('[data-project-mcp="m2"]').setValue(false)
    await wrapper.get('[data-project-secrets-save]').trigger('click')
    expect(mocks.api.updateProject).toHaveBeenCalledWith('p1', { secretIds: ['s1'], secretsVersion: 's-1' })
    const untouched = mount(ProjectSettingsDialog, { props: { project } })
    await flushPromises()
    await untouched.get('[data-project-secrets-save]').trigger('click')
    expect(mocks.api.updateProject).toHaveBeenCalledTimes(1)
    expect(untouched.emitted('close')).toHaveLength(1)
  })

  it('takes over what another window changed, keeps the own choice, and saves only on a second click', async () => {
    mocks.api.updateProject.mockRejectedValueOnce(Object.assign(new Error('changed'), { code: 'project_changed' }))
    // The other window withdrew "docs".
    mocks.api.listProjects.mockResolvedValue([{ ...project, mcpVersion: 'm-2', mcpServers: [project.mcpServers[1]] }])
    const wrapper = mount(ProjectSettingsDialog, { props: { project } })
    await flushPromises()
    await wrapper.get('[data-project-mcp="m2"]').setValue(true)
    await wrapper.get('[data-project-secrets-save]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-project-changed]').text()).toContain('Nothing was saved')
    expect(wrapper.get('[data-project-mcp="m1"]').element.checked).toBe(false)
    expect(wrapper.get('[data-project-mcp="m2"]').element.checked).toBe(true)
    expect(wrapper.findAll('[data-changed-elsewhere]')).toHaveLength(1)
    expect(wrapper.emitted('saved')).toBeUndefined()
    await wrapper.get('[data-project-secrets-save]').trigger('click')
    expect(mocks.api.updateProject).toHaveBeenLastCalledWith('p1', { mcpServerIds: ['gone', 'm2'], mcpVersion: 'm-2' })
  })

  it('reads the secrets again too, so one another window added is not taken out by the second save', async () => {
    const [x, y] = [{ id: 'x', name: 'X', delivery: 'env' }, { id: 'y', name: 'Y', delivery: 'env' }]
    mocks.api.listSecrets.mockResolvedValueOnce([x]).mockRejectedValueOnce(new Error('offline')).mockResolvedValue([x, y])
    mocks.api.updateProject.mockRejectedValueOnce(Object.assign(new Error('changed'), { code: 'project_changed' }))
    mocks.api.listProjects.mockResolvedValue([{ ...project, secretsVersion: 's-2', secretIds: ['y'] }])
    const wrapper = mount(ProjectSettingsDialog, { props: { project } })
    await flushPromises()
    await wrapper.get('[data-project-secret="x"] [data-grant-level="project"]').trigger('click')
    const save = async () => { await wrapper.get('[data-project-secrets-save]').trigger('click'); await flushPromises() }
    await save()
    // Loading failed: the next save only loads, it does not send what is known to be old.
    expect(wrapper.get('[data-project-secrets-error]').text()).toContain('could not be loaded')
    await save()
    expect(mocks.api.updateProject).toHaveBeenCalledTimes(1)
    expect(wrapper.get('[data-project-secret="y"] [aria-checked="true"]').attributes('data-grant-level')).toBe('project')
    await save()
    expect(mocks.api.updateProject).toHaveBeenLastCalledWith('p1', { secretIds: ['x', 'y'], secretsVersion: 's-2' })
  })

  it('repeats a save that did not reach every routine, with the version that save made', async () => {
    mocks.api.updateProject.mockRejectedValueOnce(Object.assign(new Error('Try again to finish.'), { code: 'routine_mcp_pending' }))
    mocks.api.listProjects.mockResolvedValue([{ ...project, mcpVersion: 'm-2', mcpServers: [...project.mcpServers, { id: 'm2', name: 'tickets' }] }])
    const wrapper = mount(ProjectSettingsDialog, { props: { project } })
    await flushPromises()
    await wrapper.get('[data-project-mcp="m2"]').setValue(true)
    await wrapper.get('[data-project-secrets-save]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-changed-elsewhere]').exists()).toBe(false)
    expect(wrapper.get('[data-project-secrets-error]').text()).toContain('Try again')
    await wrapper.get('[data-project-secrets-save]').trigger('click')
    expect(mocks.api.updateProject).toHaveBeenLastCalledWith('p1', { mcpServerIds: ['m1', 'gone', 'm2'], mcpVersion: 'm-2' })
  })

  it('keeps the dialog open on a failure, and the keyboard inside it', async () => {
    mocks.api.updateProject.mockRejectedValue(new Error('Try again to finish.'))
    const outside = document.body.appendChild(document.createElement('button'))
    outside.focus()
    const wrapper = mount(ProjectSettingsDialog, { props: { project }, attachTo: document.body })
    await flushPromises()
    expect(wrapper.get('[role="dialog"]').element.contains(document.activeElement)).toBe(true)
    const buttons = wrapper.findAll('.row button')
    buttons.at(-1).element.focus()
    await buttons.at(-1).trigger('keydown', { key: 'Tab' })
    expect(document.activeElement).toBe(wrapper.get('[data-project-secret-add]').element)
    await wrapper.get('[data-project-mcp="m1"]').setValue(false)
    await wrapper.get('[data-project-secrets-save]').trigger('click')
    await flushPromises()
    expect(wrapper.emitted('saved')).toBeUndefined()
    expect(wrapper.get('[data-project-secrets-error]').text()).toContain('Try again')
    outside.blur()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(wrapper.emitted('close')).toHaveLength(1)
    wrapper.unmount()
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('does not offer to save when the secrets could not be read', async () => {
    mocks.api.listSecrets.mockRejectedValue(new Error('offline'))
    const wrapper = mount(ProjectSettingsDialog, { props: { project: { ...project, secretIds: ['s1'] } } })
    await flushPromises()
    // Saving now would send an empty secret selection.
    expect(wrapper.get('[data-project-secrets-save]').attributes('disabled')).toBeDefined()
  })

  it('are listed in a session without a way to remove them, and give way to the session’s own', async () => {
    const wrapper = mount(McpSection, { props: { servers: library, project, selected: [] } })
    const list = wrapper.get('[data-project-mcp-servers]')
    expect(list.text()).toContain('From the project “Ops”')
    expect(list.findAll('input, button')).toHaveLength(0)
    expect(list.text()).not.toContain('is used instead')
    await wrapper.setProps({ json: '{"mcpServers":{"docs":{}}}' })
    expect(wrapper.get('[data-from-project="m1"]').text()).toContain('own “docs” is used instead')
    await wrapper.setProps({ projectOnly: true })
    expect(wrapper.findAll('input, textarea')).toHaveLength(0)
  })

  it('that are missing are named with their reason', () => {
    const wrapper = mount(ProjectMcpNote, { props: { problems: [{ name: 'old', reason: 'deleted' }, { name: 'a', reason: 'unshared' },
      { name: 'b', reason: 'secret' }, { name: 'c', reason: 'schedule' }, { name: 'd', reason: 'limited' }, { name: '', reason: 'deleted', own: true }] } })
    expect(wrapper.text()).toContain('Project MCP server “old” (last known name) cannot be used: deleted.')
    expect(wrapper.text()).toContain('“a” (last known name) cannot be used: no longer shared with you.')
    expect(wrapper.text()).toContain('“b” cannot be used: its secret cannot be read')
    expect(wrapper.text()).toContain('“c” does not reach this routine')
    expect(wrapper.text()).toContain('“d” is not given to this session: the session that started it did not have it.')
    expect(wrapper.text()).toContain('An MCP server selected for this routine cannot be used: deleted.')
    expect(wrapper.get('[data-mcp-cut-off]').text()).toContain('change the credential at the provider')
    expect(mount(ProjectMcpNote, { props: { problems: [{ name: 'b', reason: 'secret' }] } }).text()).toContain('already running keeps the servers it started with')
    expect(mount(ProjectMcpNote, { props: { routine: true, problems: [{ name: 'old', reason: 'deleted' }] } }).text())
      .toContain('runs until then still get the previous servers')
  })

  it('that could not leave a routine keep the project, and the sidebar says so', async () => {
    mocks.api.deleteProject.mockRejectedValue(new Error('Try again to finish.'))
    const wrapper = mount(ProjectSidebar, { global: { stubs: { teleport: true } }, props: { projects: [{ ...project, sortOrder: 0 }], sessions: [], active: null, query: '' } })
    await wrapper.get('[data-project-menu="p1"] button').trigger('click')
    await wrapper.findAll('button').find(b => b.text() === 'Delete project').trigger('click')
    await wrapper.get('dialog form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('“Ops” was not deleted: Try again to finish.')
    expect(wrapper.emitted('projects-changed')).toHaveLength(1)
  })

  it('stay away while a project is being deleted, until that is finished or undone', async () => {
    mocks.api.deleteProject.mockReset().mockResolvedValue(null)
    mocks.api.keepProject.mockResolvedValue(project)
    const wrapper = mount(ProjectSidebar, { props: { projects: [{ ...project, sortOrder: 0, deleting: true }], sessions: [], active: null, query: '' } })
    expect(wrapper.get('[data-project-deleting="p1"]').text()).toContain('Being deleted')
    expect(wrapper.find('[data-project-new="p1"]').exists()).toBe(false)
    await wrapper.get('[data-project-keep]').trigger('click')
    await wrapper.get('[data-project-delete-retry]').trigger('click')
    await flushPromises()
    expect(mocks.api.keepProject).toHaveBeenCalledWith('p1')
    expect(mocks.api.deleteProject).toHaveBeenCalledWith('p1')
    expect(wrapper.emitted('projects-changed')).toHaveLength(2)
  })
})

it('starts with agent controls enabled and saves only the changed switch', async () => {
  const wrapper = mount(ProjectSettingsDialog, { props: { project } })
  await flushPromises()
  const check = wrapper.get('[data-project-agent-controls]')
  expect(check.element.checked).toBe(true)
  await check.setValue(false)
  await wrapper.get('[data-project-secrets-save]').trigger('click')
  expect(mocks.api.updateProject).toHaveBeenCalledWith(project.id, { agentControls: false })
  wrapper.unmount()
})
