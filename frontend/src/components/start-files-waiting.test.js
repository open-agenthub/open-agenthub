// @vitest-environment happy-dom
import { it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import StartFilesWaiting from './StartFilesWaiting.vue'

it.each(['Collaborator', 'Viewer'])('shows %s the countdown without owner controls', async accessRole => {
  vi.useFakeTimers()
  const wrapper = mount(StartFilesWaiting, { props: {
    session: { accessRole, title: 'Review', phase: 'Running',
      waitingForFiles: { total: 1, missing: 1, deadline: new Date(Date.now() + 120000).toISOString() } }
  } })
  try {
    expect(wrapper.find('button,input').exists()).toBe(false)
    expect(wrapper.text()).toContain('The owner can finish this upload.')
    const status = wrapper.get('[role=status]').element
    const changes = vi.fn()
    const observer = new MutationObserver(changes)
    observer.observe(status, { subtree: true, childList: true, characterData: true })
    await vi.advanceTimersByTimeAsync(61000)
    expect(wrapper.text()).toContain('1 min left')
    expect(changes).not.toHaveBeenCalled()
    observer.disconnect()
  } finally { wrapper.unmount(); vi.useRealTimers() }
})

it('uses the hub clock for the upload deadline on a slow phone', async () => {
  const { setHubTime } = await import('../lib/clock.js')
  const hub = Math.floor(Date.now() / 1000) * 1000 + 1200000
  setHubTime(new Headers({ Date: new Date(hub).toUTCString() }))
  const wrapper = mount(StartFilesWaiting, { props: {
    session: { phase: 'Running', waitingForFiles: { total: 1, missing: 1, deadline: new Date(hub + 600000).toISOString() } }
  } })
  try {
    expect(wrapper.text()).toContain('10 min left')
  } finally {
    wrapper.unmount()
    setHubTime(new Headers({ Date: new Date().toUTCString() }))
  }
})
