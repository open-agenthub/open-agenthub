// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({ api: { listSecrets: vi.fn(), mcpServers: vi.fn(), updateProject: vi.fn(), deleteProject: vi.fn() } }))
vi.mock('../api.js', () => ({ api: mocks.api }))

import McpSection from './McpSection.vue'
import ProjectMcpNote from './ProjectMcpNote.vue'
import ProjectSettingsDialog from './ProjectSettingsDialog.vue'
import ProjectSidebar from './ProjectSidebar.vue'

const library = [{ id: 'm1', name: 'docs', kind: 'raw' }, { id: 'm2', name: 'tickets', kind: 'raw' }]
const project = { id: 'p1', name: 'Ops', secretIds: [], mcpServers: [{ id: 'm1', name: 'docs' }, { id: 'gone', name: 'old', problem: 'deleted' }] }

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
    expect(mocks.api.updateProject).toHaveBeenCalledWith('p1', { secretIds: [], mcpServerIds: ['m1', 'm2'] })
  })

  it('leaves the servers out of a save that did not touch them, and keeps the dialog open on a failure', async () => {
    mocks.api.updateProject.mockRejectedValue(new Error('1 routine(s) still have the previous MCP servers of this project. Try again to finish.'))
    const wrapper = mount(ProjectSettingsDialog, { props: { project } })
    await flushPromises()
    await wrapper.get('[data-project-secrets-save]').trigger('click')
    await flushPromises()
    expect(mocks.api.updateProject).toHaveBeenCalledWith('p1', { secretIds: [] })
    expect(wrapper.emitted('saved')).toBeUndefined()
    expect(wrapper.get('[data-project-secrets-error]').text()).toContain('Try again')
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
      { name: 'b', reason: 'secret' }, { name: 'c', reason: 'schedule' }] } })
    expect(wrapper.text()).toContain('Project MCP server “old” was not added: deleted.')
    expect(wrapper.text()).toContain('“a” was not added: no longer shared with you.')
    expect(wrapper.text()).toContain('“b” was not added: its secret cannot be read')
    expect(wrapper.text()).toContain('“c” does not reach this routine')
  })

  it('that could not leave a routine keep the project, and the sidebar says so', async () => {
    vi.stubGlobal('confirm', () => true)
    mocks.api.deleteProject.mockRejectedValue(new Error('Try again to finish.'))
    const wrapper = mount(ProjectSidebar, { props: { projects: [{ ...project, sortOrder: 0 }], sessions: [], active: null, query: '' } })
    await wrapper.get('[data-project-menu="p1"] button').trigger('click')
    await wrapper.findAll('button').find(b => b.text() === 'Delete project').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('“Ops” was not deleted: Try again to finish.')
    expect(wrapper.emitted('projects-changed')).toBeUndefined()
  })
})
