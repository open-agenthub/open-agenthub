// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import DeveloperSettings from './DeveloperSettings.vue'
import { auth } from '../auth.js'

vi.mock('../auth.js', () => ({ auth: { user: 'one' } }))
beforeEach(() => {
  localStorage.clear()
  auth.user = 'one'
})

const dialog = connected => mount(DeveloperSettings, { props: { connected },
  slots: { default: '<input data-resource="memoryLimit">' } })
const expanded = wrapper => wrapper.get('button').attributes('aria-expanded') === 'true'

it('uses the connected provider default until this user chooses', async () => {
  const first = dialog(false)
  expect(expanded(first)).toBe(false)
  await first.setProps({ connected: true })
  expect(expanded(first)).toBe(true)
  await first.get('button').trigger('click')
  expect(expanded(dialog(true))).toBe(false)
  auth.user = 'two'
  expect(expanded(dialog(true))).toBe(true)
})

it('preserves a manual choice across a late lookup and a reload', async () => {
  const wrapper = dialog(false)
  await wrapper.get('button').trigger('click')
  await wrapper.get('button').trigger('click')
  await wrapper.setProps({ connected: true })
  expect(expanded(wrapper)).toBe(false)
  await wrapper.get('button').trigger('click')
  expect(expanded(dialog(false))).toBe(true)
})

it('opens for validation without saving that as a preference', async () => {
  const wrapper = dialog(false)
  wrapper.vm.show()
  await wrapper.vm.$nextTick()
  expect(expanded(wrapper)).toBe(true)
  expect(expanded(dialog(false))).toBe(false)
})
