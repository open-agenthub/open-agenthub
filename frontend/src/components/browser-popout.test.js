// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import BrowserPopout from './BrowserPopout.vue'
afterEach(() => vi.unstubAllGlobals())
it('accepts state only from its opener at the same origin', async () => {
  const opener = { postMessage: vi.fn() }
  vi.stubGlobal('opener', opener)
  const wrapper = mount(BrowserPopout, { global: { stubs: { BrowserPane: true } } })
  expect(opener.postMessage).toHaveBeenCalledWith({ type: 'browser-popout-ready' }, location.origin)
  const data = { type: 'browser-popout-state', session: { id: 's1' }, canWrite: true, sharedToken: 'private-share' }
  async function message(source, origin) {
    window.dispatchEvent(new MessageEvent('message', { source, origin, data }))
    await wrapper.vm.$nextTick()
  }
  await message(opener, 'https://example.com')
  await message(window, location.origin)
  expect(wrapper.find('browser-pane-stub').exists()).toBe(false)
  await message(opener, location.origin)
  expect(wrapper.findComponent({ name: 'BrowserPane' }).props('sharedToken')).toBe('private-share')
  // The picture has the window to itself (#826); closing the window brings the browser back.
  expect(wrapper.findAll('button')).toHaveLength(0)
  // Its title is the only place left to say that somebody may only watch.
  expect(document.title).toBe('Session · Browser')
  Object.assign(data, { canWrite: false, session: { id: 's1', title: 'Fix checkout' } })
  await message(opener, location.origin)
  expect(document.title).toBe('Read-only · Fix checkout · Browser')
  wrapper.unmount()
})
