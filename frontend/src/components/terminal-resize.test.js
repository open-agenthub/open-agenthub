// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import TerminalPane from './TerminalPane.vue'

const mocks = vi.hoisted(() => ({ terminals: [], sockets: [], observers: [], dims: null }))

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    constructor(options) {
      this.written = []; this.options = options; this.cols = 80; this.rows = 24; this.resizeCalls = []
      this.lines = []
      this.buffer = { active: { baseY: 0, getLine: y => ({ length: this.cols, translateToString: (_, start = 0) => (this.lines[y] || '').slice(start),
        getCell: x => ({ getChars: () => this.lines[y]?.[x] || '', isDim: () => !!this.dim }) }) } }
      mocks.terminals.push(this)
    }
    loadAddon() {} open() {} write(data, callback) { this.written.push(data); callback?.() } dispose() {}
    onData(callback) { this.input = callback }
    resize(cols, rows) { this.cols = cols; this.rows = rows; this.resizeCalls.push([cols, rows]) }
  }
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
    proposeDimensions() { return mocks.dims }
  }
}))
vi.mock('../api.js', () => ({
  api: { getTranscript: vi.fn().mockResolvedValue('') },
  terminalUrl: vi.fn().mockResolvedValue('ws://terminal'),
  shellUrl: vi.fn().mockResolvedValue('ws://shell'),
  sharedTerminalUrl: vi.fn().mockReturnValue('ws://shared'),
  getSharedTranscript: vi.fn().mockResolvedValue('')
}))

class MockSocket {
  static OPEN = 1
  static CLOSING = 2
  constructor(url) { this.url = url; this.readyState = MockSocket.OPEN; this.sent = []; mocks.sockets.push(this) }
  send(value) { this.sent.push(JSON.parse(value)) }
  close() {}
}
class MockResizeObserver {
  constructor(callback) { this.callback = callback; mocks.observers.push(this) }
  observe() {} disconnect() {}
}

let rafQueue
function runFrame() {
  const callbacks = rafQueue
  rafQueue = []
  callbacks.forEach(cb => cb && cb())
}

function setHostSize(wrapper, width, height) {
  const el = wrapper.get('.term').element
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: width })
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: height })
}

async function mountRunningPane() {
  const wrapper = mount(TerminalPane, { props: { session: { id: 's1', phase: 'Running' } } })
  await Promise.resolve(); await Promise.resolve()
  mocks.sockets[0].onopen()
  return wrapper
}

describe('terminal fit/resize stability', () => {
  beforeEach(() => {
    mocks.terminals.length = 0
    mocks.sockets.length = 0
    mocks.observers.length = 0
    mocks.dims = null
    rafQueue = []
    globalThis.WebSocket = MockSocket
    globalThis.ResizeObserver = MockResizeObserver
    globalThis.requestAnimationFrame = cb => rafQueue.push(cb)
    globalThis.cancelAnimationFrame = () => {}
  })

  // #748: xterm turns only http(s) OSC 8 uris into links while no handler allows more (pinned in
  // lib/terminal-links.test.js). A javascript: link opened through its default handler would run
  // in a popup on the app's origin.
  it('keeps non-http terminal links switched off', async () => {
    const wrapper = await mountRunningPane()
    expect(mocks.terminals[0].options.linkHandler?.allowNonHttpProtocols).not.toBe(true)
    wrapper.unmount()
  })

  // #520: a handshake the path held (a starved replica behind the ingress) never opened and never
  // closed, and the pane only retries from onclose, so it stayed "disconnected" until a reload.
  it('gives up on a handshake that never completes and connects again', async () => {
    vi.useFakeTimers()
    class Pending extends MockSocket {
      constructor(url) { super(url); this.readyState = 0; this.listeners = {} }
      addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback) }
      close() { if (this.readyState === 0) { this.readyState = 3; this.listeners.close?.forEach(cb => cb()); this.onclose?.() } }
    }
    globalThis.WebSocket = Pending
    const wrapper = mount(TerminalPane, { props: { session: { id: 's1', phase: 'Running' } } })
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.sockets).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(mocks.sockets).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(wrapper.emitted('status')?.at(-1)).toEqual(['disconnected'])
    await vi.advanceTimersByTimeAsync(2000)
    expect(mocks.sockets).toHaveLength(2)
    mocks.sockets[1].readyState = MockSocket.OPEN
    mocks.sockets[1].onopen()
    expect(wrapper.emitted('status').at(-1)).toEqual(['connected'])
    wrapper.unmount()
    vi.useRealTimers()
  })

  it('consumes activity frames without rendering them as terminal text', async () => {
    const wrapper = await mountRunningPane()
    const socket = mocks.sockets[0]
    const frame = JSON.stringify({ type: 'agenthub', subtype: 'activity', state: 'working', source: 'hooks' })
    socket.onmessage({ data: frame })
    expect(wrapper.emitted('activity').at(-1)).toEqual([{ state: 'working', source: 'hooks' }])
    expect(mocks.terminals[0].written).not.toContain(frame)
    socket.onclose()
    expect(wrapper.emitted('activity').at(-1)[0].state).toBe('unknown')
    wrapper.unmount()
  })
  it('clears a menu from the live screen while output continues faster than the settling interval', async () => {
    vi.useFakeTimers()
    const wrapper = await mountRunningPane()
    try {
      const term = mocks.terminals[0], socket = mocks.sockets[0]
      term.lines = ['Select a mode', '› 1. First', '  2. Second', 'Enter to select']
      socket.onmessage({ data: 'menu redraw' })
      await vi.advanceTimersByTimeAsync(150)
      expect(wrapper.emitted('menu').at(-1)[0]?.kind).toBe('choice')
      // Selecting starts a command: spinner writes must not postpone reading the new screen.
      term.lines = ['Working…']
      for (let i = 0; i < 4; i++) {
        socket.onmessage({ data: 'spinner redraw' })
        await vi.advanceTimersByTimeAsync(50)
      }
      expect(wrapper.emitted('menu').at(-1)).toEqual([null])
      term.lines = ['Choose effort', '› 1. Low', '  2. High', 'Enter to select']
      socket.onmessage({ data: 'submenu redraw' })
      await vi.advanceTimersByTimeAsync(150)
      expect(wrapper.emitted('menu').at(-1)[0]?.title).toBe('Choose effort')
    } finally { wrapper.unmount(); vi.useRealTimers() }
  })

  it('uses bracketed paste and a delayed Enter on the existing connection for workspace messages', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = await mountRunningPane()
      const delivery = wrapper.vm.submitMessage('first line\nsecond line\u001b[201~')
      expect(mocks.sockets).toHaveLength(1)
      expect(mocks.sockets[0].sent.at(-1)).toEqual({ type: 'input', data: '\u001b[200~first line\nsecond line[201~\u001b[201~' })
      await vi.advanceTimersByTimeAsync(150)
      await delivery
      expect(mocks.sockets[0].sent.at(-1)).toEqual({ type: 'input', data: '\r' })
      wrapper.vm.interruptAgent()
      expect(mocks.sockets[0].sent.at(-1)).toEqual({ type: 'interrupt', stop: true })
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  // #148: each attachment path is a paste of its own, ahead of the text, and Enter comes last.
  it('pastes attachment paths one by one before the text, then submits', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = await mountRunningPane()
      const socket = mocks.sockets[0]
      await wrapper.setProps({ session: { id: 's1', phase: 'Running', agent: 'Claude' } })
      const terminal = mocks.terminals[0]
      const draw = value => {
        terminal.lines = ['────', '❯ ' + value, '────']
        Object.assign(terminal.buffer.active, { cursorY: 1, cursorX: 2 + value.length })
      }
      draw('')
      const delivery = wrapper.vm.submitMessage('What is this?', { paths: ['/workspace/a.png', '/workspace/b.png'] })
      await vi.advanceTimersByTimeAsync(800)
      draw('[Image #1]')
      await vi.advanceTimersByTimeAsync(150)
      draw('[Image #1] [Image #2]')
      await vi.advanceTimersByTimeAsync(150)
      draw('[Image #1] [Image #2] What is this?')
      await vi.advanceTimersByTimeAsync(150)
      draw('')
      await vi.advanceTimersByTimeAsync(150)
      await delivery
      expect(socket.sent.filter(value => value.type === 'input').map(value => value.data)).toEqual([
        '\u001b[200~/workspace/a.png\u001b[201~', '\u001b[200~/workspace/b.png\u001b[201~',
        '\u001b[200~ What is this?\u001b[201~', '\r'])
      const imageOnly = wrapper.vm.submitMessage('', { paths: ['/workspace/c.png'] })
      await vi.advanceTimersByTimeAsync(150)
      draw('[Image #3]')
      await vi.advanceTimersByTimeAsync(150)
      draw('')
      await vi.advanceTimersByTimeAsync(150)
      await imageOnly
      expect(socket.sent.slice(-2).map(value => value.data)).toEqual(['\u001b[200~/workspace/c.png\u001b[201~', '\r'])
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  it.each([['Claude', '❯'], ['Codex', '›']])('waits for each %s file and the cleared prompt', async (agent, prompt) => {
    vi.useFakeTimers()
    try {
      const wrapper = await mountRunningPane()
      await wrapper.setProps({ session: { id: 's1', phase: 'Running', agent } })
      const terminal = mocks.terminals[0], socket = mocks.sockets[0]
      const draw = value => {
        terminal.lines = [prompt + ' [Image #1]', '────', prompt + ' ' + value, '────', 'status [Image #1]']
        Object.assign(terminal.buffer.active, { cursorY: 2, cursorX: 2 + value.length })
        socket.onmessage({ data: value })
      }
      draw('')
      const inputs = () => socket.sent.filter(item => item.type === 'input').map(item => item.data)
      let done = false
      const sent = wrapper.vm.submitMessage('', { paths: ['/a.png', '/b.png'] }).then(() => { done = true })
      await vi.advanceTimersByTimeAsync(900)
      expect(inputs()).toHaveLength(1)
      draw('[Image #1]')
      await vi.advanceTimersByTimeAsync(900)
      expect(inputs()).toHaveLength(2)
      draw('[Image #1] [Image #2]')
      await vi.advanceTimersByTimeAsync(900)
      expect(inputs().slice(2)).toEqual(['\r'])
      expect(done).toBe(false)
      draw('')
      await vi.advanceTimersByTimeAsync(200)
      await sent
      expect(inputs()).toHaveLength(3)
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  it('leaves a previous file in the terminal alone and never submits on timeout', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = await mountRunningPane()
      await wrapper.setProps({ session: { id: 's1', phase: 'Running', agent: 'Codex' } })
      const terminal = mocks.terminals[0], socket = mocks.sockets[0]
      terminal.lines = ['› [Image #1]']
      Object.assign(terminal.buffer.active, { cursorY: 0, cursorX: 12 })
      const submit = () => wrapper.vm.submitMessage('', { paths: ['/a.png'] })
      await expect(submit()).rejects.toMatchObject({ retryable: true, message: expect.stringContaining('already has text or a file') })
      terminal.lines = ['Starting…']
      await expect(submit()).rejects.toMatchObject({ retryable: true, message: expect.stringContaining('input is not ready') })
      expect(socket.sent.filter(item => item.type === 'input')).toHaveLength(0)
      terminal.lines = ['› Ask Codex to do anything']
      terminal.dim = true
      terminal.buffer.active.cursorX = 2
      const failed = expect(submit()).rejects.toThrow('input box')
      await vi.advanceTimersByTimeAsync(20000)
      await failed
      expect(socket.sent.filter(item => item.type === 'input').map(item => item.data))
        .toEqual(['\u001b[200~/a.png\u001b[201~'])
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  // One file on its way in Claude's prompt, 1 ms before our Enter is due.
  async function almostSent(agent = 'Claude') {
    const wrapper = await mountRunningPane()
    await wrapper.setProps({ session: { id: 's1', phase: 'Running', agent } })
    const terminal = mocks.terminals[0], socket = mocks.sockets[0]
    const draw = (text, cursorX) => { terminal.lines = ['❯ ' + text]; Object.assign(terminal.buffer.active, { cursorY: 0, cursorX }) }
    draw('', 2)
    const result = wrapper.vm.submitMessage('', { paths: ['/demo.csv'] }).then(() => 'sent', error => error.message)
    draw('/demo.csv', 11)
    await vi.advanceTimersByTimeAsync(agent === 'Cursor' ? 1199 : 149)
    return { wrapper, terminal, socket, draw, result, enters: () => socket.sent.filter(item => item.data === '\r').length }
  }

  it.each(['Claude', 'Cursor'])('never presses Enter in a menu that opened just before (%s)', async agent => {
    vi.useFakeTimers()
    try {
      const { wrapper, terminal, result, enters } = await almostSent(agent)
      terminal.lines.push('Select a mode', '› 1. First', '  2. Second', 'Enter to select')
      await vi.advanceTimersByTimeAsync(16000)
      expect(await result).toContain('may still be in the input box')
      expect(enters()).toBe(0)
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  it('leaves the message to a person who types or answers meanwhile', async () => {
    vi.useFakeTimers()
    try {
      for (const act of [({ terminal }) => terminal.input('\r'), ({ wrapper }) => wrapper.vm.sendKeys(['\r'])]) {
        mocks.terminals.length = mocks.sockets.length = 0
        const pane = await almostSent()
        void act(pane)
        await vi.advanceTimersByTimeAsync(16000)
        expect(await pane.result).toContain('Check the agent terminal')
        expect(pane.enters()).toBe(1)
        pane.wrapper.unmount()
      }
    } finally { vi.useRealTimers() }
  })

  it('marks the keys for a menu, and not those a person presses (#1210)', async () => {
    const wrapper = await mountRunningPane()
    await wrapper.vm.sendKeys(['\r'])
    expect(mocks.sockets[0].sent.at(-1)).toEqual({ type: 'input', data: '\r', menu: true })
    await wrapper.vm.sendKeys(['\x1b[A'], { menu: false })
    expect(mocks.sockets[0].sent.at(-1)).toEqual({ type: 'input', data: '\x1b[A' })
    wrapper.unmount()
  })

  it('goes on when the terminal itself reports focus or answers a query', async () => {
    vi.useFakeTimers()
    try {
      const { wrapper, terminal, socket, draw, result, enters } = await almostSent()
      for (const reply of ['\x1b[I', '\x1b[O', '\x1b[?1;2c', '\x1b[5;3R', '\x1b]11;rgb:0/0/0\x1b\\', '\x1b[<0;4;5M']) terminal.input(reply)
      await vi.advanceTimersByTimeAsync(1)
      expect(enters()).toBe(1)
      // The empty prompt counts as soon as it is drawn, also when somebody types right after.
      draw('', 2)
      socket.onmessage({ data: 'redraw' })
      draw('next', 6)
      await vi.advanceTimersByTimeAsync(200)
      expect(await result).toBe('sent')
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  it('ends a path on its own with a space in OpenCode, which would look for a command', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = await mountRunningPane()
      await wrapper.setProps({ session: { id: 's1', phase: 'Running', agent: 'OpenCode' } })
      const terminal = mocks.terminals[0], socket = mocks.sockets[0]
      const draw = (text, cursorX) => { terminal.lines = ['', '  ┃', '  ┃  ' + text, '  ┃', '  ┃  Build', '  ╹▀▀▀']; Object.assign(terminal.buffer.active, { cursorY: 2, cursorX }) }
      draw('', 5)
      const sent = wrapper.vm.submitMessage('', { paths: ['/demo.csv'] })
      draw('/demo.csv', 14)
      await vi.advanceTimersByTimeAsync(400)
      expect(socket.sent.filter(item => item.type === 'input').map(item => item.data))
        .toEqual(['\x1b[200~/demo.csv\x1b[201~', '\x1b[200~ \x1b[201~', '\r'])
      draw('', 5)
      await vi.advanceTimersByTimeAsync(200)
      await sent
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  it('does not take text for an empty prompt because the cursor is at its start', async () => {
    vi.useFakeTimers()
    try {
      const { wrapper, draw, result } = await almostSent()
      await vi.advanceTimersByTimeAsync(1)
      draw('/demo.csv', 2)
      await vi.advanceTimersByTimeAsync(16000)
      expect(await result).toContain('may still be in the input box')
      draw('existing draft', 2)
      const writes = mocks.sockets[0].sent.length
      await expect(wrapper.vm.submitMessage('', { paths: ['/demo.csv'] })).rejects.toThrow('already has text')
      expect(mocks.sockets[0].sent).toHaveLength(writes)
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  it('keeps Cursor file sends available without a prompt reader', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = await mountRunningPane()
      await wrapper.setProps({ session: { id: 's1', phase: 'Running', agent: 'Cursor' } })
      const socket = mocks.sockets[0]
      const sent = wrapper.vm.submitMessage('', { paths: ['/one.png'] })
      await vi.advanceTimersByTimeAsync(500)
      expect(socket.sent.at(-1).data).toContain('one.png')
      await vi.advanceTimersByTimeAsync(2000)
      await sent
      expect(socket.sent.filter(item => item.data === '\r')).toHaveLength(1)
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  it('accepts a cleared prompt when the new turn immediately shows a menu', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = await mountRunningPane()
      await wrapper.setProps({ session: { id: 's1', phase: 'Running', agent: 'Claude' } })
      const terminal = mocks.terminals[0], socket = mocks.sockets[0]
      terminal.lines = ['❯ ']
      Object.assign(terminal.buffer.active, { cursorY: 0, cursorX: 2 })
      const sent = wrapper.vm.submitMessage('', { paths: ['/demo.csv'] })
      terminal.lines = ['❯ /demo.csv']
      terminal.buffer.active.cursorX = 11
      await vi.advanceTimersByTimeAsync(149)
      socket.onmessage({ data: 'redraw' })
      await vi.advanceTimersByTimeAsync(1)
      terminal.lines = ['❯ ', 'Select a mode', '› 1. First', '  2. Second', 'Enter to select']
      terminal.buffer.active.cursorX = 2
      await vi.advanceTimersByTimeAsync(150)
      expect(wrapper.emitted('menu').at(-1)[0].kind).toBe('choice')
      await sent
      expect(socket.sent.filter(item => item.data === '\r')).toHaveLength(1)
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  it('does not repeat Enter or confirm a file that stays in the prompt', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = await mountRunningPane()
      await wrapper.setProps({ session: { id: 's1', phase: 'Running', agent: 'Claude' } })
      const terminal = mocks.terminals[0], socket = mocks.sockets[0]
      terminal.lines = ['────', '❯ ', '────']
      Object.assign(terminal.buffer.active, { cursorY: 1, cursorX: 2 })
      const failed = expect(wrapper.vm.submitMessage('', { paths: ['/demo.csv'] })).rejects.toThrow('Check the agent terminal')
      terminal.lines[1] += '/demo.csv'
      terminal.buffer.active.cursorX += 9
      socket.onmessage({ data: 'paste' })
      await vi.advanceTimersByTimeAsync(30000)
      await failed
      expect(socket.sent.filter(item => item.data === '\r')).toHaveLength(1)
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  it('cancels the pending Enter when the session switches', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = await mountRunningPane()
      const socket = mocks.sockets[0]
      const delivery = wrapper.vm.submitMessage('old prompt')
      const rejected = expect(delivery).rejects.toThrow('Connection changed')
      await wrapper.setProps({ session: { id: 's2', phase: 'Running' } })
      await rejected
      await vi.advanceTimersByTimeAsync(150)
      expect(socket.sent.filter(value => value.data === '\r')).toEqual([])
      expect(mocks.sockets[1].sent.filter(value => value.type === 'input')).toEqual([])
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  it('Stop cancels a pending Enter and leaves the interrupt keys to the driver', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = await mountRunningPane()
      const socket = mocks.sockets[0]
      const rejected = expect(wrapper.vm.submitMessage('draft')).rejects.toThrow('Check the agent terminal')
      const start = socket.sent.length
      wrapper.vm.interruptAgent()
      await rejected
      await vi.advanceTimersByTimeAsync(150)
      expect(socket.sent.slice(start)).toEqual([{ type: 'interrupt', stop: true }])
      wrapper.unmount()
    } finally { vi.useRealTimers() }
  })

  it('rejects workspace input and interrupts after write access is revoked', async () => {
    const wrapper = await mountRunningPane()
    await wrapper.setProps({ readonly: true })
    await expect(wrapper.vm.submitMessage('forbidden')).rejects.toThrow('disconnected')
    expect(() => wrapper.vm.interruptAgent()).toThrow('disconnected')
    expect(mocks.sockets[0].sent.filter(value => ['input', 'interrupt'].includes(value.type))).toEqual([])
    wrapper.unmount()
  })

  it('sends the initial size once on socket open', async () => {
    await mountRunningPane()
    expect(mocks.sockets[0].sent).toEqual([{ type: 'subscribe', channel: 'activity' }, { type: 'resize', cols: 80, rows: 24 }])
  })

  it('coalesces observer bursts into a single fit per animation frame', async () => {
    const wrapper = await mountRunningPane()
    setHostSize(wrapper, 800, 600)
    mocks.dims = { cols: 100, rows: 30 }

    for (let i = 0; i < 5; i++) mocks.observers[0].callback()
    expect(rafQueue).toHaveLength(1)
    runFrame()

    expect(mocks.terminals[0].resizeCalls).toEqual([[100, 30]])
    expect(mocks.sockets[0].sent.filter(f => f.type === 'resize')).toEqual([
      { type: 'resize', cols: 80, rows: 24 },
      { type: 'resize', cols: 100, rows: 30 }
    ])
  })

  it('does not resize or send frames when proposed dimensions are unchanged', async () => {
    const wrapper = await mountRunningPane()
    setHostSize(wrapper, 800, 600)
    mocks.dims = { cols: 100, rows: 30 }
    mocks.observers[0].callback()
    runFrame()

    mocks.observers[0].callback()
    runFrame()
    mocks.observers[0].callback()
    runFrame()

    expect(mocks.terminals[0].resizeCalls).toEqual([[100, 30]])
    expect(mocks.sockets[0].sent.filter(f => f.type === 'resize')).toHaveLength(2)
  })

  it('skips fitting while the host has no size (hidden pane)', async () => {
    const wrapper = await mountRunningPane()
    setHostSize(wrapper, 0, 0)
    mocks.dims = { cols: 100, rows: 30 }
    mocks.observers[0].callback()
    runFrame()

    expect(mocks.terminals[0].resizeCalls).toEqual([])

    setHostSize(wrapper, 800, 600)
    await wrapper.setProps({ session: { id: 's1', phase: 'Running' }, active: true })
    mocks.observers[0].callback()
    runFrame()
    expect(mocks.terminals[0].resizeCalls).toEqual([[100, 30]])
  })

  it('ignores invalid proposed dimensions', async () => {
    const wrapper = await mountRunningPane()
    setHostSize(wrapper, 800, 600)
    mocks.dims = { cols: NaN, rows: NaN }
    mocks.observers[0].callback()
    runFrame()

    expect(mocks.terminals[0].resizeCalls).toEqual([])
    expect(mocks.sockets[0].sent.filter(f => f.type === 'resize')).toHaveLength(1)
  })

  it('does not send a fallback size when a large terminal leaves the screen', async () => {
    const wrapper = await mountRunningPane()
    setHostSize(wrapper, 1440, 900)
    mocks.dims = { cols: 180, rows: 45 }
    mocks.observers[0].callback()
    runFrame()
    const sent = mocks.sockets[0].sent
    await wrapper.setProps({ active: false })
    expect(sent.at(-1)).toEqual({ type: 'terminal-hidden' })
    await wrapper.setProps({ active: true })
    runFrame()
    expect(sent.at(-1)).toEqual({ type: 'resize', cols: 180, rows: 45 })
    wrapper.unmount()
  })

  it('leaves the keyboard grid and announces the same grid again when reopened', async () => {
    const wrapper = await mountRunningPane()
    setHostSize(wrapper, 360, 420)
    mocks.dims = { cols: 40, rows: 7 }
    mocks.observers[0].callback()
    runFrame()
    await wrapper.setProps({ active: false })
    expect(mocks.sockets[0].sent.at(-1)).toEqual({ type: 'resize', cols: 80, rows: 24, workspace: true })
    await wrapper.setProps({ active: true })
    runFrame()
    expect(mocks.sockets[0].sent.at(-1)).toEqual({ type: 'resize', cols: 40, rows: 7 })
    mocks.dims = { cols: 40, rows: 25 }
    mocks.observers[0].callback()
    runFrame()
    expect(mocks.sockets[0].sent.at(-1)).toEqual({ type: 'resize', cols: 40, rows: 25 })
  })

  it('refits when the pane becomes active again', async () => {
    const wrapper = await mountRunningPane()
    setHostSize(wrapper, 800, 600)
    mocks.dims = { cols: 120, rows: 40 }

    await wrapper.setProps({ session: { id: 's1', phase: 'Running' }, active: false })
    await wrapper.setProps({ session: { id: 's1', phase: 'Running' }, active: true })
    runFrame()

    expect(mocks.terminals[0].resizeCalls).toEqual([[120, 40]])
  })

  it('leaves with F6 and keeps every other key for the program', async () => {
    const wrapper = mount(TerminalPane, { props: { session: { id: 's1', phase: 'Running' } } })
    const press = init => { const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }); wrapper.get('.term').element.dispatchEvent(event); return event.defaultPrevented }
    for (const init of [{ key: 'Tab' }, { key: 'Escape' }, ...['shiftKey', 'ctrlKey', 'altKey', 'metaKey'].map(held => ({ key: 'F6', [held]: true }))]) expect(press(init)).toBe(false)
    expect(wrapper.emitted('leave')).toBeUndefined()
    expect(press({ key: 'F6' })).toBe(true)
    expect(wrapper.emitted('leave')).toHaveLength(1)
    expect(wrapper.text()).toContain('Press F6 to go to the session controls.')
    wrapper.unmount()
  })
})
