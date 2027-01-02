// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ProjectSettingsDialog from './ProjectSettingsDialog.vue'
import { api } from '../api.js'

vi.mock('../api.js', () => ({ api: {
  listSecrets: vi.fn(), listSessions: vi.fn(), listProjects: vi.fn(), mcpServers: vi.fn(),
  upsertSecret: vi.fn(), updateProject: vi.fn()
} }))
const stored = { name: 'ACCOUNT', delivery: 'env', id: 'existing' }
const project = { id: 'p', name: 'Reports', secretsVersion: 'v1', secretIds: [] }
const created = { name: 'REPORT', delivery: 'env', id: 'new' }
beforeEach(() => {
  vi.clearAllMocks()
  api.listSecrets.mockImplementation(async () => [stored])
  api.listProjects.mockResolvedValue([project])
  api.listSessions.mockResolvedValue([{}, { sharedBy: 'other' }, { secretIds: [] }, { phase: 'Paused' }, { projectId: 'other' }]
    .map(s => ({ projectId: 'p', phase: 'Running', ...s })))
  api.mcpServers.mockResolvedValue([])
  api.upsertSecret.mockResolvedValue(created)
  api.updateProject.mockImplementation(async (_, changes) => ({ ...project, ...changes, secretsVersion: 'v2' }))
})
async function dialog(props = project) {
  const w = mount(ProjectSettingsDialog, { props: { project: props } })
  await flushPromises()
  return w
}
async function start(w, name) {
  await w.findAll('button').find(b => b.text() === 'Add secret').trigger('click')
  await w.get('form input').setValue(name)
  await flushPromises()
}
it('offers a namesake and adds its id alone, preserving other choices for Save', async () => {
  const w = await dialog()
  await w.get('input[type=checkbox]').setValue(false)
  await start(w, stored.name)
  expect(w.text()).toContain('1 running session follows')
  await w.findAll('button').find(b => b.text() === 'Add existing secret').trigger('click')
  await flushPromises()
  expect(api.upsertSecret).not.toHaveBeenCalled()
  expect(api.updateProject).toHaveBeenCalledWith('p', { secretIds: ['existing'], secretsVersion: 'v1' })
  await w.get('[data-project-secrets-save]').trigger('click')
  expect(api.updateProject).toHaveBeenLastCalledWith('p', { agentControls: false })
  w.unmount()
})
it.each(['env', 'file'])('blocks duplicate %s destinations before creating anything', async delivery => {
  api.listSecrets.mockResolvedValueOnce([{ ...stored, delivery }])
  const w = await dialog({ ...project, secretIds: [stored.id] })
  await start(w, stored.name)
  await w.get('select').setValue(delivery)
  expect(w.get('[data-secret-conflict]').text()).toContain('Only one value')
  await w.get('form').trigger('submit')
  expect(api.upsertSecret).not.toHaveBeenCalled()
  w.unmount()
})
it('clears the value and retries only the attachment against the latest selection', async () => {
  const w = await dialog()
  await start(w, created.name)
  await w.get('input[type=password]').setValue('sample text')
  api.updateProject.mockRejectedValueOnce(new Error())
  await w.get('form').trigger('submit')
  await flushPromises()
  expect(w.find('form input').exists()).toBe(false)
  api.listProjects.mockResolvedValue([{ ...project, secretIds: ['existing'], secretsVersion: 'v3' }])
  api.listSecrets.mockResolvedValue([stored, created])
  await w.get('form').trigger('submit')
  await flushPromises()
  expect(api.upsertSecret).toHaveBeenCalledTimes(1)
  expect(api.updateProject).toHaveBeenLastCalledWith('p', { secretIds: ['existing', 'new'], secretsVersion: 'v3' })
  w.unmount()
})

async function uncertain(found) {
  const w = await dialog()
  await start(w, created.name)
  await w.get('input[type=password]').setValue('sample text')
  api.upsertSecret.mockRejectedValueOnce(new Error())
  api.listSecrets.mockImplementation(async () => [stored, ...found])
  await submit(w)
  return w
}
async function submit(w) {
  await w.get('form').trigger('submit')
  await flushPromises()
}

it('recovers the new id after losing the create response and never posts twice', async () => {
  const w = await uncertain([created])
  expect(w.find('form input').exists()).toBe(false)
  expect(w.text()).toContain('Retry adding')
  await submit(w)
  expect(api.upsertSecret).toHaveBeenCalledTimes(1)
  expect(api.updateProject).toHaveBeenCalledWith('p', { secretIds: ['new'], secretsVersion: 'v1' })
  w.unmount()
})

it('only checks again until the library answers, then keeps the unsaved value', async () => {
  const w = await dialog()
  await start(w, created.name)
  await w.get('input[type=password]').setValue('sample text')
  api.upsertSecret.mockRejectedValueOnce(new Error())
  api.listSecrets.mockRejectedValueOnce(new Error())
  await submit(w)
  expect(w.get('form .primary').text()).toBe('Check again')
  await submit(w)
  expect(w.text()).toContain('It is not in your library')
  expect(w.get('input[type=password]').element.value).toBe('sample text')
  expect(api.upsertSecret).toHaveBeenCalledTimes(1)
  w.unmount()
})

it('requires a choice between two new ids', async () => {
  const w = await uncertain([created, { ...created, id: 'other' }])
  await submit(w)
  expect(api.updateProject).not.toHaveBeenCalled()
  await w.findAll('button').find(b => b.text().includes('(other)')).trigger('click')
  await flushPromises()
  expect(api.updateProject).toHaveBeenCalledWith('p', { secretIds: ['other'], secretsVersion: 'v1' })
  w.unmount()
})

it('asks before attaching an id whose destination changed', async () => {
  const w = await uncertain([created])
  api.listSecrets.mockResolvedValue([stored, { ...created, name: 'OTHER', delivery: 'file' }])
  await submit(w)
  expect(w.text()).toContain('~/.secrets/OTHER')
  expect(api.updateProject).not.toHaveBeenCalled()
  await w.findAll('button').find(b => b.text().includes('Add OTHER')).trigger('click')
  await flushPromises()
  expect(w.text()).toContain('OTHER added to this project')
  w.unmount()
})
