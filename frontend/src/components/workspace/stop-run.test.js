// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import StopRun from './StopRun.vue'

const api = vi.hoisted(() => ({ checkRunStop: vi.fn(), stopRun: vi.fn() }))
vi.mock('../../api.js', () => ({ api }))
const session = { id: 's1', mode: 'Scheduled', title: 'Review', executionGeneration: 1 }
const target = { launch: 'job', pod: 'pod' }
let view
afterEach(() => {
  view.unmount()
  vi.resetAllMocks()
  vi.useRealTimers()
})

async function request() {
  view = mount(StopRun, { props: { session }, attachTo: document.body })
  await view.get('button').trigger('click')
  await flushPromises()
  document.querySelector('dialog button[type=submit]')?.click()
  await flushPromises()
}

it.each([{ launch: 'next' }, { pod: 'replacement' }])('releases the old runtime hint on a new target %o', async change => {
  api.checkRunStop.mockResolvedValueOnce({ ...target, updateRuntime: true }).mockResolvedValueOnce({ ...target, ...change })
  await request()
  expect(view.text()).toContain('Update the session runtime')
  await view.setProps({ session: { ...session } })
  await flushPromises()
  expect(view.get('button').text()).toBe('Stop run')
  expect(api.stopRun).not.toHaveBeenCalled()
})

it('keeps the stop during a disappearing pod but offers a retry after one minute', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  api.checkRunStop.mockResolvedValueOnce(target).mockRejectedValueOnce({ status: 409 })
  await request()
  expect(api.stopRun).toHaveBeenCalledWith('s1', target)
  await view.setProps({ session: { ...session } })
  await flushPromises()
  await vi.advanceTimersByTimeAsync(59_999)
  expect(view.text()).toContain('Stopping and saving')
  await vi.advanceTimersByTimeAsync(1)
  expect(view.text()).toContain('Could not confirm')
  expect(view.get('button').text()).toBe('Stop run')
})

it.each([{ launch: 'next' }, { pod: 'replacement' }])('clears the timeout only when the target changes %o', async change => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  api.checkRunStop.mockResolvedValueOnce(target).mockResolvedValueOnce(target).mockResolvedValueOnce({ ...target, ...change })
  await request()
  await vi.advanceTimersByTimeAsync(60_000)
  await view.setProps({ session: { ...session } })
  await flushPromises()
  expect(view.text()).toContain('Could not confirm')
  await view.setProps({ session: { ...session } })
  await flushPromises()
  expect(view.text()).toBe('Stop run')
  expect(api.stopRun).toHaveBeenCalledTimes(1)
})
