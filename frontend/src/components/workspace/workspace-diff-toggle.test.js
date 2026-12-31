// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import SessionWorkspace from '../SessionWorkspace.vue'
vi.mock('../../api.js', () => ({
  api: { sessionFileCapabilities: async () => ({}), listSessionFiles: async () => [], getFilePresentation: async () => ({ revision: 0 }) },
  getSharedWorkspaceDiff: vi.fn(), getSharedFileCapabilities: vi.fn(), getSharedFilePresentation: vi.fn(),
  listSharedSessionFiles: vi.fn(), sessionEventsUrl: vi.fn(), sharedSessionEventsUrl: vi.fn()
}))
vi.mock('../../lib/live.js', () => ({ openSessionEvents: () => ({ close() {} }) }))
const viewers = []
function viewer(browser = 'Stopped') {
  const wrapper = mount(SessionWorkspace, { props: { session: { id: 's1', browser: { phase: browser } } },
    global: { stubs: { WorkspaceDiffPane: true, FilesPane: true, BrowserPane: true } }, slots: { default: '<div>Agent</div>' } })
  viewers.push(wrapper); return wrapper
}
const diff = wrapper => wrapper.findComponent({ name: 'WorkspaceDiffPane' })
const show = async (wrapper, name) => { await wrapper.vm.show(name); await flushPromises() }
afterEach(() => { for (const wrapper of viewers.splice(0)) wrapper.unmount() })

it('mounts Changes, which polls the pod, only for the viewer who has it open', async () => {
  const first = viewer(), second = viewer(); await flushPromises()
  expect(diff(first).exists()).toBe(false)
  await show(first, 'changes'); await show(second, 'files')
  expect(diff(first).exists()).toBe(true)
  expect(diff(second).exists()).toBe(false)
  await show(first, 'files')
  expect(diff(first).exists()).toBe(false)
})

it('leaves Changes for another pane and for another session', async () => {
  const wrapper = viewer('Running'); await flushPromises()
  await show(wrapper, 'changes')
  await show(wrapper, 'browser')
  expect(diff(wrapper).exists()).toBe(false)
  await show(wrapper, 'changes')
  await wrapper.setProps({ session: { id: 's2', browser: { phase: 'Stopped' } } })
  expect(diff(wrapper).exists()).toBe(false)
})
