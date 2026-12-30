// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import WorkspaceComposer from './WorkspaceComposer.vue'
import { heldQueues, sendErrors, sending, workspaceDrafts, workspaceQueues } from '../../lib/session-drafts.js'

// #115: a message written while the session starts is queued and sent once the agent is ready.
const wrappers = []
afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
  workspaceDrafts.clear()
  sending.clear()
  sendErrors.clear()
  heldQueues.clear()
  workspaceQueues.clear()
})

function composer(props) {
  const wrapper = mount(WorkspaceComposer, { props: { sessionId: 's1', enabled: false, queueable: true, send: vi.fn().mockResolvedValue(), ...props } })
  wrappers.push(wrapper)
  return wrapper
}

async function queue(wrapper, text) {
  await wrapper.get('textarea').setValue(text)
  await wrapper.get('form').trigger('submit')
}

describe('composer queue while the session starts', () => {
  it('accepts a message while starting, shows it as queued, and sends it once in order when ready', async () => {
    const sent = []
    const send = vi.fn(async text => { sent.push(text) })
    const wrapper = composer({ send })
    expect(wrapper.get('textarea').element.disabled).toBe(false)
    expect(wrapper.get('button[type=submit]').attributes('aria-label')).toBe('Queue')

    await queue(wrapper, 'first task')
    await queue(wrapper, 'second task')
    expect(send).not.toHaveBeenCalled()
    expect(wrapper.get('textarea').element.value).toBe('')
    const rows = wrapper.findAll('[data-queued-message]')
    expect(rows.map(row => row.get('.queued-text').text())).toEqual(['first task', 'second task'])
    expect(rows[0].text()).toContain('will be sent when the agent is ready')

    await wrapper.setProps({ enabled: true, queueable: false })
    await flushPromises()
    expect(sent).toEqual(['first task', 'second task'])
    expect(wrapper.findAll('[data-queued-message]')).toHaveLength(0)

    // A reconnect later does not send anything a second time.
    await wrapper.setProps({ enabled: false, queueable: true })
    await wrapper.setProps({ enabled: true, queueable: false })
    await flushPromises()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('sends the second message only after the first one was submitted', async () => {
    let finishFirst
    const send = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve })).mockResolvedValue()
    const wrapper = composer({ send })
    await queue(wrapper, 'one')
    await queue(wrapper, 'two')
    await wrapper.setProps({ enabled: true, queueable: false })
    await flushPromises()
    expect(send.mock.calls.map(call => call[0])).toEqual(['one'])
    finishFirst()
    await flushPromises()
    expect(send.mock.calls.map(call => call[0])).toEqual(['one', 'two'])
  })

  it('lets a queued message be edited or withdrawn before it goes out', async () => {
    const send = vi.fn().mockResolvedValue()
    const wrapper = composer({ send })
    await queue(wrapper, 'drop me')
    await queue(wrapper, 'fix me')
    await wrapper.findAll('[data-queued-withdraw]')[0].trigger('click')
    await wrapper.get('[data-queued-edit]').trigger('click')
    expect(wrapper.findAll('[data-queued-message]')).toHaveLength(0)
    expect(wrapper.get('textarea').element.value).toBe('fix me')

    await wrapper.setProps({ enabled: true, queueable: false })
    await flushPromises()
    expect(send).not.toHaveBeenCalled()
  })

  it('puts the queue back into the draft when the session fails to start', async () => {
    const wrapper = composer()
    await queue(wrapper, 'first')
    await wrapper.get('textarea').setValue('still typing')
    await wrapper.setProps({ queueable: false })
    expect(wrapper.findAll('[data-queued-message]')).toHaveLength(0)
    expect(wrapper.get('textarea').element.value).toBe('first\n\nstill typing')
  })

  it('keeps a message queued when the agent drops before anything was written, and sends it on reconnect', async () => {
    const send = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Agent is disconnected'), { retryable: true }))
      .mockResolvedValue()
    const wrapper = composer({ send })
    await queue(wrapper, 'task')
    await wrapper.setProps({ enabled: true, queueable: false })
    await flushPromises()
    expect(wrapper.findAll('[data-queued-message]')).toHaveLength(1)

    await wrapper.setProps({ enabled: false, queueable: true })
    await wrapper.setProps({ enabled: true, queueable: false })
    await flushPromises()
    expect(send.mock.calls.map(call => call[0])).toEqual(['task', 'task'])
    expect(wrapper.findAll('[data-queued-message]')).toHaveLength(0)
  })

  it('returns a message to the draft when a send failed after it may have reached the terminal', async () => {
    const send = vi.fn().mockRejectedValue(new Error('Connection changed. Check the agent terminal before retrying your draft.'))
    const wrapper = composer({ send })
    await queue(wrapper, 'maybe sent')
    await wrapper.setProps({ enabled: true, queueable: false })
    await flushPromises()
    expect(send).toHaveBeenCalledTimes(1)
    expect(wrapper.findAll('[data-queued-message]')).toHaveLength(0)
    expect(wrapper.get('textarea').element.value).toBe('maybe sent')
    expect(wrapper.get('[role=alert]').text()).toContain('Check the agent terminal')
  })

  it('keeps the queue per session across a remount and sends it when that session is ready', async () => {
    const send = vi.fn().mockResolvedValue()
    const first = composer({ send })
    await queue(first, 'for s1')
    await first.setProps({ sessionId: 's2' })
    expect(first.findAll('[data-queued-message]')).toHaveLength(0)
    first.unmount()
    wrappers.splice(wrappers.indexOf(first), 1)

    composer({ sessionId: 's1', enabled: true, queueable: false, send })
    await flushPromises()
    expect(send).toHaveBeenCalledWith('for s1')
  })

  // A send outlives its composer: whoever opens the session meanwhile must neither repeat nor lose it.
  describe('left while a message is being sent', () => {
    const deferred = () => { let end; const send = vi.fn(() => new Promise((resolve, reject) => { end = { resolve, reject } })); return { send, end: () => end } }

    it('a composer opened meanwhile waits, and shows an empty field once it is sent', async () => {
      const { send, end } = deferred()
      const first = composer({ enabled: true, send })
      await queue(first, 'only once')
      first.unmount()
      const again = composer({ enabled: true, send })
      expect(again.get('textarea').element.disabled).toBe(true)
      end().resolve()
      await flushPromises()
      expect(again.get('textarea').element.value).toBe('')
      expect(again.get('textarea').element.disabled).toBe(false)
      expect(send).toHaveBeenCalledTimes(1)
    })

    it('sends a queued message once, and the next one from the new composer', async () => {
      const { send, end } = deferred()
      const first = composer({ send })
      await queue(first, 'one')
      await queue(first, 'two')
      await first.setProps({ enabled: true })
      first.unmount()
      const next = vi.fn().mockResolvedValue()
      const again = composer({ enabled: true, send: next })
      await flushPromises()
      expect(next).not.toHaveBeenCalled()
      expect(again.get('[data-queued-edit]').element.disabled).toBe(true)
      end().resolve()
      await flushPromises()
      expect(send.mock.calls).toEqual([['one']])
      expect(next.mock.calls).toEqual([['two']])
      expect(again.findAll('[data-queued-message]')).toHaveLength(0)
    })

    it('one that may have reached the terminal comes back as a draft with the reason, not by itself', async () => {
      const { send, end } = deferred()
      const first = composer({ send })
      await queue(first, 'maybe sent')
      await first.setProps({ enabled: true })
      first.unmount()
      end().reject(new Error('Connection changed. Check the agent terminal before retrying your draft.'))
      await flushPromises()
      const next = vi.fn().mockResolvedValue()
      const again = composer({ enabled: true, send: next })
      await flushPromises()
      expect(next).not.toHaveBeenCalled()
      expect(again.get('textarea').element.value).toBe('maybe sent')
      expect(again.get('[role=alert]').text()).toContain('Check the agent terminal')
    })

    it('one that was not written is tried again once by the new composer, without a loop', async () => {
      const { send, end } = deferred()
      const first = composer({ send })
      await queue(first, 'later')
      await first.setProps({ enabled: true })
      first.unmount()
      const next = vi.fn().mockRejectedValue(Object.assign(new Error('Agent is disconnected'), { retryable: true }))
      const again = composer({ enabled: true, send: next })
      end().reject(Object.assign(new Error('Agent is disconnected'), { retryable: true }))
      await flushPromises()
      expect(next).toHaveBeenCalledTimes(1)
      expect(again.findAll('[data-queued-message]')).toHaveLength(1)
    })
  })

  // The first of two may have reached the agent. Sending the second at once hid the reason and turned the order round.
  describe('a queued message that failed holds back the ones after it', () => {
    const uncertain = () => new Error('Connection changed. Check the agent terminal before retrying your draft.')
    async function failed({ remount }) {
      let reject
      const first = composer({ send: vi.fn(() => new Promise((_resolve, no) => { reject = no })) })
      for (const text of ['one', 'two', 'three']) await queue(first, text)
      await first.setProps({ enabled: true })
      const send = vi.fn().mockResolvedValue()
      let current = first
      if (remount) { first.unmount(); current = composer({ enabled: true, send }) }
      else await first.setProps({ send })
      reject(uncertain())
      await flushPromises()
      if (remount === 'twice') { current.unmount(); current = composer({ enabled: true, send }) }
      await flushPromises()
      return { wrapper: current, send }
    }
    const waiting = wrapper => wrapper.findAll('.queued-text').map(row => row.text())

    for (const remount of [false, true, 'twice']) {
      it(`keeps the reason, and sends the draft before the rest (remount: ${remount})`, async () => {
        const { wrapper, send } = await failed({ remount })
        expect(send).not.toHaveBeenCalled()
        expect(wrapper.get('textarea').element.value).toBe('one')
        expect(waiting(wrapper)).toEqual(['two', 'three'])
        expect(wrapper.get('[data-queue-held] [role=alert]').text()).toContain('Check the agent terminal')
        // A reconnect decides nothing for the person.
        await wrapper.setProps({ enabled: false, queueable: true })
        await wrapper.setProps({ enabled: true })
        expect(send).not.toHaveBeenCalled()

        await wrapper.get('form').trigger('submit')
        await flushPromises()
        expect(send.mock.calls.map(call => call[0])).toEqual(['one', 'two', 'three'])
        expect(wrapper.find('[role=alert]').exists()).toBe(false)
      })
    }

    it('Continue sends the rest; the draft and its reason stay', async () => {
      const { wrapper, send } = await failed({ remount: true })
      await wrapper.get('[data-queue-continue]').trigger('click')
      await flushPromises()
      expect(send.mock.calls.map(call => call[0])).toEqual(['two', 'three'])
      expect(wrapper.get('textarea').element.value).toBe('one')
      expect(wrapper.find('[data-queue-held]').exists()).toBe(false)
      expect(wrapper.get('[role=alert]').text()).toContain('Check the agent terminal')
    })

    it('stays held when the draft fails again', async () => {
      const { wrapper, send } = await failed({ remount: true })
      send.mockRejectedValueOnce(new Error('Still no connection.'))
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(send).toHaveBeenCalledTimes(1)
      expect(waiting(wrapper)).toEqual(['two', 'three'])
      expect(wrapper.get('[data-queue-held]').text()).toContain('Still no connection.')
    })

    it('keeps the order when the draft is queued again, or the session stops', async () => {
      let { wrapper, send } = await failed({ remount: true })
      await wrapper.setProps({ enabled: false, queueable: true })
      await wrapper.get('form').trigger('submit')
      expect(waiting(wrapper)).toEqual(['one', 'two', 'three'])
      await wrapper.setProps({ enabled: true })
      await flushPromises()
      expect(send.mock.calls.map(call => call[0])).toEqual(['one', 'two', 'three'])
      wrapper.unmount()

      ;({ wrapper } = await failed({ remount: true }))
      await wrapper.setProps({ enabled: false, queueable: false })
      expect(wrapper.get('textarea').element.value).toBe('one\n\ntwo\n\nthree')
    })

    it('without anything left in the queue there is nothing to continue', async () => {
      const { wrapper } = await failed({ remount: true })
      for (let i = 0; i < 2; i++) await wrapper.get('[data-queued-withdraw]').trigger('click')
      expect(wrapper.find('[data-queue-held]').exists()).toBe(false)
      expect(wrapper.get('[role=alert]').text()).toContain('Check the agent terminal')
    })
  })

  it('stays closed to input when the session neither runs nor starts', () => {
    const wrapper = composer({ queueable: false })
    expect(wrapper.get('textarea').element.disabled).toBe(true)
  })
})
