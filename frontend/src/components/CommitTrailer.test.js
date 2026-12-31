// @vitest-environment happy-dom
import { ref } from 'vue'
import { expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import CommitTrailer from './CommitTrailer.vue'
import { api } from '../api.js'

vi.mock('../api.js', () => ({ api: { trailer: vi.fn(), setTrailer: vi.fn() } }))

async function show(scope, policy, modelValue = null, isAdmin = false) {
  api.trailer.mockResolvedValueOnce(policy)
  const wrapper = mount(CommitTrailer, { props: { scope, modelValue }, global: { provide: { isAdmin: ref(isAdmin) } } })
  await flushPromises()
  return wrapper
}

it('explains the exact line and lets a session opt out', async () => {
  const view = await show('session', { instance: true, personal: true })
  expect(view.get('code').text()).toBe('Generated-with: Open AgentHub (https://open-agenthub.github.io)')
  expect(view.get('input').element.checked).toBe(true)
  await view.get('input').setValue(false)
  expect(view.emitted('update:modelValue')).toEqual([[false]])
})

it.each([['personal', false], ['instance', true]])('saves the %s preference immediately', async (scope, instance) => {
  const view = await show(scope, { instance: true, personal: true })
  api.setTrailer.mockResolvedValueOnce({ instance: !instance, personal: false })
  await view.get('input').setValue(false)
  await flushPromises()
  expect(api.setTrailer).toHaveBeenCalledWith(false, instance)
  expect(view.get('input').element.checked).toBe(false)
  expect(view.get('[role=status]').text()).toContain('saved')
})

it.each([[true, false], [true, true]])('shows the locked policy for enterprise=%s and instance=%s', async (enterprise, instance) => {
  const view = await show('session', { enterprise, instance, personal: !instance }, !instance)
  expect(view.get('input').element.disabled).toBe(true)
  expect(view.get('input').element.checked).toBe(instance)
})

it.each(['session', 'personal'])('allows Community %s opt-out even when globally off', async scope => {
  const view = await show(scope, { enterprise: false, instance: false, personal: true })
  expect(view.get('input').element.disabled).toBe(false)
  expect(view.text()).toContain('Off for everyone')
})

it.each(['session', 'personal'])('locks Enterprise %s and explains why', async scope => {
  const view = await show(scope, { enterprise: true, instance: true, personal: false })
  expect(view.get('input').element.disabled).toBe(true)
  expect(view.text()).toContain('On for this instance. Administrators set it for everyone in Settings → Session defaults → Commits.')
  expect(view.find('a').exists()).toBe(false)
})

it.each(['session', 'personal'])('opens defaults for an administrator without replacing the %s page', async scope => {
  const view = await show(scope, { enterprise: true, instance: false }, null, true)
  expect(view.text()).toContain('Off for this instance.')
  expect(view.get('a').attributes()).toMatchObject({ href: '/settings/session-defaults', target: '_blank', rel: 'opener' })
  api.trailer.mockResolvedValueOnce({ enterprise: true, instance: true })
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(view.text()).toContain('On for this instance.')
  expect(view.get('input').element.disabled).toBe(true)
  expect(view.emitted('update:modelValue')).toBeUndefined()
  view.unmount()
})
