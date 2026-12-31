// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { sendErrors, sending, workspaceDrafts, workspaceQueues } from '../../lib/session-drafts.js'
import WorkspaceComposer from './WorkspaceComposer.vue'

let wrapper
afterEach(() => {
  wrapper.unmount()
  for (const store of [workspaceDrafts, sending, sendErrors, workspaceQueues]) store.clear()
})
const button = () => wrapper.find('[data-conversation-start]')
function setup(props = {}) {
  wrapper = mount(WorkspaceComposer, { props: { sessionId: 'one', enabled: true, dictation: 'off', conversation: { reason: '' }, send: vi.fn(async () => {}), ...props } })
}

it('offers conversation mode only in an empty field', async () => {
  setup()
  await button().trigger('click')
  expect(wrapper.emitted('converse')).toHaveLength(1)
  await wrapper.get('textarea').setValue('typing')
  expect(button().exists()).toBe(false)
  await wrapper.setProps({ conversation: null })
  await wrapper.get('textarea').setValue('')
  expect(button().exists()).toBe(false)
})

it('names the reason instead of starting where the mode cannot work', async () => {
  setup({ conversation: { reason: 'It needs text.' } })
  expect(button().attributes()).toMatchObject({ 'aria-disabled': 'true', title: 'It needs text.' })
  await button().trigger('click')
  expect(wrapper.emitted('converse')).toBeUndefined()
  expect(wrapper.emitted('converse-refused')).toEqual([['It needs text.']])
})

it('sends spoken words like typed ones, through the queue too, and keeps them when that fails', async () => {
  setup({ conversation: 'on' })
  expect(wrapper.get('form').element.style.display).toBe('none')
  expect(await wrapper.vm.sendWords('Run it')).toBe(true)
  expect(wrapper.props('send')).toHaveBeenCalledExactlyOnceWith('Run it')
  expect(wrapper.vm.waiting).toBe(false)
  await wrapper.setProps({ enabled: false, queueable: true })
  expect(await wrapper.vm.sendWords('Later')).toBe(true)
  expect(wrapper.vm.waiting).toBe(true)
  await wrapper.setProps({ enabled: false, queueable: false })
  expect(await wrapper.vm.sendWords('Never')).toBe(false)
  workspaceQueues.clear()
  await wrapper.setProps({ enabled: true, send: vi.fn(async () => { throw new Error('Not sent.') }) })
  await wrapper.get('textarea').setValue('')
  expect(await wrapper.vm.sendWords('Kept')).toBe(false)
  expect(wrapper.get('textarea').element.value).toBe('Kept')
})
