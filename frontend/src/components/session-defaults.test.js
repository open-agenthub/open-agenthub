// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ sessionDefaults: vi.fn(), setSessionDefaults: vi.fn(), setRepositorySettingsDefault: vi.fn() }))
vi.mock('../api.js', () => ({ api }))
import SessionDefaultsPane from './SessionDefaultsPane.vue'

const stored = more => ({ autoApprove: true, chartDefault: true, overridden: false, repositorySettings: 'AsToday', ...more })

it('sets the default for a repository’s own agent settings, and shows what is stored when that fails', async () => {
  api.sessionDefaults.mockResolvedValue(stored())
  api.setRepositorySettingsDefault.mockResolvedValueOnce(stored({ repositorySettings: 'OffUnlessChosen' })).mockRejectedValueOnce(new Error('offline'))
  const wrapper = mount(SessionDefaultsPane, { global: { stubs: { CommitTrailer: true } } })
  await flushPromises()
  const select = wrapper.get('[data-repository-settings-default]')
  expect(select.element.value).toBe('AsToday')
  expect(select.findAll('option').map(option => option.text())).toEqual(['On for connected accounts', 'Off unless chosen'])
  expect(wrapper.text()).toContain('Existing ones keep their setting')
  await select.setValue('OffUnlessChosen'); await flushPromises()
  expect(api.setRepositorySettingsDefault).toHaveBeenCalledWith('OffUnlessChosen')
  expect(wrapper.text()).toContain('Left out everywhere')
  await select.setValue('AsToday'); await flushPromises()
  expect(wrapper.get('[role=alert]').text()).toBe('offline')
  expect(select.element.value).toBe('OffUnlessChosen')
  expect(api.setSessionDefaults).not.toHaveBeenCalled()
})
