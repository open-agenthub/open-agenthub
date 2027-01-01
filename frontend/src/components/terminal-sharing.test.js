// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import TerminalPane from './TerminalPane.vue'
import TerminalView from './TerminalView.vue'

const terminalMocks = vi.hoisted(() => ({ terminals: [], sockets: [], observers: [] }))

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    constructor(options) { this.options = options; this.cols = 80; this.rows = 24; this.written = []; terminalMocks.terminals.push(this) }
    loadAddon() {} open() {} write(value) { this.written.push(value) } dispose() {}
    onData(callback) { this.input = callback }
  }
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }))
vi.mock('../api.js', () => ({
  api: { getTranscript: vi.fn().mockResolvedValue(''), getConversation: vi.fn().mockResolvedValue({ source: 'scrollback', entries: [], text: '', nextOffset: 0, length: 0 }) },
  terminalUrl: vi.fn().mockResolvedValue('ws://terminal'),
  shellUrl: vi.fn().mockResolvedValue('ws://shell'),
  sharedTerminalUrl: vi.fn().mockReturnValue('ws://shared'),
  browserUrl: vi.fn().mockResolvedValue('ws://browser'),
  sharedBrowserUrl: vi.fn().mockReturnValue('ws://shared-browser'),
  getSharedTranscript: vi.fn().mockResolvedValue(''),
  getSharedConversation: vi.fn().mockResolvedValue({ source: 'scrollback', entries: [], text: '', nextOffset: 0, length: 0 })
}))

class MockSocket {
  static OPEN = 1
  static CLOSING = 2
  constructor(url) { this.url = url; this.readyState = MockSocket.OPEN; this.sent = []; terminalMocks.sockets.push(this) }
  send(value) { this.sent.push(JSON.parse(value)) }
  close() {}
}
class MockResizeObserver {
  constructor(callback) { this.callback = callback; terminalMocks.observers.push(this) }
  observe() {} disconnect() {}
}

describe('shared terminal capabilities', () => {
  beforeEach(() => {
    terminalMocks.terminals.length = 0
    terminalMocks.sockets.length = 0
    terminalMocks.observers.length = 0
    globalThis.WebSocket = MockSocket
    globalThis.ResizeObserver = MockResizeObserver
  })

  it('does not register viewer input or send viewer resize frames', async () => {
    mount(TerminalPane, { props: { session: { id: 's1', phase: 'Running' }, readonly: true } })
    await Promise.resolve(); await Promise.resolve()
    terminalMocks.sockets[0].onopen()
    terminalMocks.observers[0].callback()

    expect(new URL(terminalMocks.sockets[0].url).searchParams.get('activity')).toBe('1')
    expect(terminalMocks.terminals[0].input).toBeUndefined()
    expect(terminalMocks.sockets[0].sent).toEqual([{ type: 'subscribe', channel: 'activity' }])
  })

  it('converts bare line feeds only when replaying a saved transcript', async () => {
    const { api } = await import('../api.js')
    api.getTranscript.mockResolvedValueOnce('line one\nline two\n')
    mount(TerminalPane, { props: { session: { id: 's1', phase: 'Succeeded' } } })
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()

    expect(terminalMocks.terminals[0].options.convertEol).toBe(true)
    expect(terminalMocks.terminals[0].written).toEqual(['line one\nline two\n'])

    mount(TerminalPane, { props: { session: { id: 's2', phase: 'Running' } } })
    await Promise.resolve(); await Promise.resolve()
    expect(terminalMocks.terminals[1].options.convertEol).toBe(false)
  })

  it.each([true, false])('keeps the composer draft for a dialog the chat cannot answer (guard %s)', async guarded => {
    const wrapper = mount(TerminalPane, { props: { session: { id: 's1', phase: 'Running' } } })
    await Promise.resolve(); await Promise.resolve()
    const socket = terminalMocks.sockets[0]
    const frame = data => socket.onmessage({ data: JSON.stringify({ type: 'agenthub', ...data }) })
    frame({ subtype: 'activity', source: 'hooks', ...(guarded ? { guard: 1, state: 'idle' } : { state: 'waiting' }) })
    const pending = wrapper.vm.submitMessage('later')
    if (guarded) frame({ subtype: 'input', accepted: false })
    await expect(pending).rejects.toMatchObject({ inputBlocked: true, retryable: true })
    expect(socket.sent.filter(m => m.type === 'input').map(m => m.guard)).toEqual(guarded ? [true] : [])
    wrapper.unmount()
  })

  it('forwards collaborator input', async () => {
    mount(TerminalPane, { props: { session: { id: 's1', phase: 'Running' }, readonly: false } })
    await Promise.resolve(); await Promise.resolve()
    terminalMocks.terminals[0].input('hello')

    expect(terminalMocks.sockets[0].sent).toContainEqual({ type: 'input', data: 'hello' })
  })

  it('does not render a shell tab for collaborators', () => {
    const wrapper = mount(TerminalView, {
      props: { session: { id: 's1', title: 'Shared', phase: 'Running', accessRole: 'Collaborator' } },
      global: { stubs: { TerminalPane: true } }
    })

    expect(wrapper.text()).not.toContain('Shell')
  })
})
