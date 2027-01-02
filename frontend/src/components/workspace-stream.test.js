// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import WorkspaceStream from './workspace/WorkspaceStream.vue'
import { chatDrafts, draftAttachments, sendErrors, sending } from '../lib/session-drafts.js'

const mocks = vi.hoisted(() => ({ sockets: [], transcript: '', uploadError: null }))

vi.mock('../api.js', () => ({
  api: {
    getTranscript: vi.fn().mockImplementation(() => Promise.resolve(mocks.transcript)),
    reserveSessionFile: vi.fn().mockResolvedValue({ file: { id: 'file-1' }, upload: { kind: 'proxy', url: '/upload' } }),
    uploadSessionFile: vi.fn().mockImplementation(() => mocks.uploadError ? Promise.reject(mocks.uploadError) : Promise.resolve()),
    completeSessionFile: vi.fn().mockResolvedValue({ id: 'file-1', name: 'shot.png', mimeType: 'image/png', size: 12, state: 'Ready' }),
    deleteSessionFile: vi.fn().mockResolvedValue(null)
  },
  terminalUrl: vi.fn().mockResolvedValue('ws://terminal'),
  sharedTerminalUrl: vi.fn().mockReturnValue('ws://shared'),
  getSharedTranscript: vi.fn().mockImplementation(() => Promise.resolve(mocks.transcript))
}))

class MockSocket {
  static OPEN = 1
  constructor(url) {
    this.url = url; this.readyState = MockSocket.OPEN; this.sent = []; mocks.sockets.push(this)
    queueMicrotask(() => this.onopen?.())
  }
  send(value) { this.sent.push(JSON.parse(value)) }
  close() { this.closed = true }
}

const line = value => JSON.stringify(value) + '\n'

function expectStopHidden(button) {
  expect(button.attributes('data-working')).toBe('false')
  expect(button.classes()).toContain('idle')
  expect(button.attributes('aria-hidden')).toBe('true')
  expect(button.attributes('tabindex')).toBe('-1')
  expect(button.attributes('disabled')).toBeDefined()
}

describe('WorkspaceStream', () => {
  afterEach(() => vi.unstubAllGlobals())
  beforeEach(() => {
    chatDrafts.clear()
    draftAttachments.clear()
    sending.clear()
    sendErrors.clear()
    mocks.sockets.length = 0
    mocks.transcript = ''
    mocks.uploadError = null
    globalThis.WebSocket = MockSocket
  })

  it('keeps chat dictation editable and excludes viewers and share links', async () => {
    const session = { id: 'speech', phase: 'Running' }
    let recognition
    vi.stubGlobal('isSecureContext', true)
    sessionStorage.setItem('agenthub.dictationNotice.browser', 'accepted')
    vi.stubGlobal('SpeechRecognition', class {
      start() { recognition = this }
      abort() {}
    })
    const wrapper = mount(WorkspaceStream, { props: { session, dictation: 'browser' } })
    await flushPromises()
    const field = wrapper.get('[data-chat-input]')
    await field.setValue('draft')
    await wrapper.get('.voice-input').trigger('click')
    await field.trigger('keydown', { key: 'Enter' })
    expect(wrapper.get('[data-chat-send]').element.disabled).toBe(true)
    recognition.onresult({ results: [{ isFinal: true, 0: { transcript: 'words' } }] })
    await flushPromises()
    expect(field.element.value).toBe('draft words')
    expect(mocks.sockets[0].sent).toEqual([])
    await wrapper.setProps({ readonly: true })
    expect(wrapper.find('.voice-input').exists()).toBe(false)
    await wrapper.setProps({ readonly: false, sharedToken: 'link' })
    expect(wrapper.find('.voice-input').exists()).toBe(false)
    wrapper.unmount()
    sessionStorage.clear()
  })

  it('restores text when switching away from and back to a keyed chat session', async () => {
    const session = { id: 'draft-session', phase: 'Running' }
    const first = mount(WorkspaceStream, { props: { session } })
    await flushPromises()
    await first.get('[data-chat-input]').setValue('Unsent chat task')
    first.unmount()
    const restored = mount(WorkspaceStream, { props: { session } })
    await flushPromises()
    expect(restored.get('[data-chat-input]').element.value).toBe('Unsent chat task')
    restored.unmount()
  })

  it('replays a finished session from the transcript as chat items', async () => {
    mocks.transcript =
      line({ type: 'user', agenthub_echo: true, message: { content: [{ type: 'text', text: 'fix the bug' }] } }) +
      line({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Done — see `app.js`.' }] } }) +
      line({ type: 'agenthub', subtype: 'exit', code: 0, signal: null })
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Succeeded' } } })
    await flushPromises()
    expect(wrapper.find('[data-chat-user]').text()).toContain('fix the bug')
    expect(wrapper.find('[data-chat-assistant]').html()).toContain('<code>app.js</code>')
    expect(wrapper.text()).toContain('Session ended (code 0).')
    expect(wrapper.find('[data-chat-input]').exists()).toBe(false)
    expect(mocks.sockets).toHaveLength(0)
  })

  it('sends composer input as a chat message over the socket', async () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Running' } } })
    await flushPromises()
    mocks.sockets[0].onopen()
    await wrapper.find('[data-chat-input]').setValue('hello agent')
    await wrapper.find('[data-chat-send]').trigger('click')
    const sent = mocks.sockets[0].sent[0]
    expect(sent).toMatchObject({ type: 'chat', text: 'hello agent' })
    expect(sent.clientTurnId).toBeTypeOf('string')
    expect(sent.clientTurnId).toMatch(/^[a-f0-9]{32}$/)
    expect(wrapper.find('[data-chat-input]').element.value).toBe('hello agent')
    mocks.sockets[0].onmessage({ data: line({ type: 'agenthub', subtype: 'chat_delivered', clientTurnId: sent.clientTurnId }) })
    await flushPromises()
    expect(wrapper.find('[data-chat-input]').element.value).toBe('')
  })

  it('pastes an image, uploads it, and sends its ready file id', async () => {
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Running' } } })
    await flushPromises()
    const file = new File([new Uint8Array(12)], 'shot.png', { type: 'image/png', lastModified: 1 })
    await wrapper.get('[data-chat-input]').trigger('paste', { clipboardData: { files: [file] } })
    await flushPromises()
    expect(wrapper.get('[data-attachment]').text()).toContain('shot.png')
    await wrapper.get('[data-chat-send]').trigger('click')
    const sent = mocks.sockets[0].sent.at(-1)
    expect(sent).toMatchObject({ type: 'chat', text: '', attachments: ['file-1'] })
    expect(wrapper.find('[data-attachment]').exists()).toBe(true)
    const later = new File([new Uint8Array(12)], 'later.png', { type: 'image/png', lastModified: 2 })
    await wrapper.get('[data-chat-input]').trigger('paste', { clipboardData: { files: [later] } })
    await flushPromises()
    expect(wrapper.findAll('[data-attachment]')).toHaveLength(1)
    mocks.sockets[0].onmessage({ data: line({ type: 'agenthub', subtype: 'error',
      code: 'attachment_delivery_failed', clientTurnId: sent.clientTurnId }) })
    await flushPromises()
    expect(wrapper.find('[data-attachment]').exists()).toBe(true)
    await wrapper.get('[data-chat-send]').trigger('click')
    const retried = mocks.sockets[0].sent.at(-1)
    expect(retried.clientTurnId).not.toBe(sent.clientTurnId)
    mocks.sockets[0].onmessage({ data: line({ type: 'agenthub', subtype: 'chat_delivered', clientTurnId: retried.clientTurnId }) })
    await flushPromises()
    expect(wrapper.find('[data-attachment]').exists()).toBe(false)
  })

  it('keeps the draft and gates send when an upload fails', async () => {
    mocks.uploadError = Object.assign(new Error('failed'), { code: 'content_type_mismatch' })
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Running' } } })
    await flushPromises()
    await wrapper.get('[data-chat-input]').setValue('keep me')
    const file = new File([new Uint8Array(12)], 'bad.png', { type: 'image/png', lastModified: 1 })
    await wrapper.get('[data-chat-input]').trigger('paste', { clipboardData: { files: [file] } })
    await flushPromises()
    expect(wrapper.get('[data-chat-send]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-attachment-error]').text()).toContain('File content does not match its type')
    expect(wrapper.get('[data-chat-input]').element.value).toBe('keep me')
  })

  it('renders streamed events and offers Stop only while the agent works', async () => {
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Running' } } })
    await flushPromises()
    const socket = mocks.sockets[0]
    socket.onopen()
    await flushPromises()
    // Idle: no Stop to see or reach (#686); its slot is kept so the row does not move.
    expectStopHidden(wrapper.get('[data-chat-stop]'))
    socket.onmessage({ data: line({ type: 'user', agenthub_echo: true, message: { content: [{ type: 'text', text: 'go' }] } }) })
    await flushPromises()
    expect(wrapper.get('[data-chat-stop]').attributes('data-working')).toBe('true')
    expect(wrapper.get('[data-chat-stop]').classes()).not.toContain('idle')
    expect(wrapper.get('[data-chat-stop]').attributes('disabled')).toBeUndefined()
    // Stop and Send are marks only (#665), named for screen readers and in their tooltip.
    for (const [selector, label] of [['[data-chat-stop]', 'Stop the agent'], ['[data-chat-send]', 'Send']]) {
      const button = wrapper.get(selector)
      expect(button.text()).toBe('')
      expect(button.attributes('aria-label')).toBe(label)
      expect(button.attributes('title')).toBe(label)
    }
    await wrapper.find('[data-chat-stop]').trigger('click')
    expect(socket.sent).toEqual([{ type: 'interrupt' }])
    socket.onmessage({ data: line({ type: 'result', is_error: false }) })
    await flushPromises()
    expectStopHidden(wrapper.get('[data-chat-stop]'))
  })

  it('hands focus to the text field when a focused Stop hides at the turn end (#686)', async () => {
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Running' } }, attachTo: document.body })
    await flushPromises()
    const socket = mocks.sockets[0]
    socket.onopen()
    socket.onmessage({ data: line({ type: 'user', agenthub_echo: true, message: { content: [{ type: 'text', text: 'go' }] } }) })
    await flushPromises()
    wrapper.get('[data-chat-stop]').element.focus()
    expect(document.activeElement).toBe(wrapper.get('[data-chat-stop]').element)
    socket.onmessage({ data: line({ type: 'result', is_error: false }) })
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-chat-input]').element)
    wrapper.unmount()
  })

  it('leaves focus alone at the turn end when Stop did not have it', async () => {
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Running' } }, attachTo: document.body })
    await flushPromises()
    const socket = mocks.sockets[0]
    socket.onopen()
    socket.onmessage({ data: line({ type: 'user', agenthub_echo: true, message: { content: [{ type: 'text', text: 'go' }] } }) })
    await flushPromises()
    wrapper.get('[data-chat-send]').element.focus()
    const before = document.activeElement
    socket.onmessage({ data: line({ type: 'result', is_error: false }) })
    await flushPromises()
    expect(document.activeElement).toBe(before)
    wrapper.unmount()
  })

  it('puts the activity slot above the composer, so the input row does not move when it mounts (#686)', async () => {
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Running' } },
      slots: { activity: '<div data-activity-probe>Working…</div>' } })
    await flushPromises()
    const probe = wrapper.get('[data-activity-probe]').element
    const composer = wrapper.get('.composer.message-composer').element
    expect(probe.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('follows streamed output only while the reader is at the bottom', async () => {
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Running' } } })
    await flushPromises()
    const socket = mocks.sockets[0]
    socket.onopen()
    const el = wrapper.get('[data-chat-scroll]').element
    let contentHeight = 2000
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => contentHeight })
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 600 })
    const delta = text => socket.onmessage({ data: line({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text }] } }) })

    delta('first')
    await flushPromises()
    expect(el.scrollTop).toBe(2000)

    // Reader scrolls up to read earlier output; further streaming must leave the view alone.
    el.scrollTop = 300
    await wrapper.get('[data-chat-scroll]').trigger('scroll')
    for (const text of ['second', 'third', 'fourth']) {
      contentHeight += 400
      delta(text)
      await flushPromises()
      expect(el.scrollTop).toBe(300)
    }

    // Back near the bottom (inside the threshold): following resumes.
    el.scrollTop = contentHeight - 600 - 20
    await wrapper.get('[data-chat-scroll]').trigger('scroll')
    contentHeight += 400
    delta('fifth')
    await flushPromises()
    expect(el.scrollTop).toBe(contentHeight)

    // Sending from a scrolled-up position re-pins, so the reply is visible.
    el.scrollTop = 0
    await wrapper.get('[data-chat-scroll]').trigger('scroll')
    await wrapper.get('[data-chat-input]').setValue('next')
    await wrapper.get('[data-chat-send]').trigger('click')
    await flushPromises()
    expect(el.scrollTop).toBe(contentHeight)
  })

  it('preserves a stopped draft while the parent replaces input with its notice', async () => {
    chatDrafts.set('stopped-draft', 'Unsent task')
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 'stopped-draft', phase: 'Paused' } } })
    await flushPromises()
    expect(wrapper.find('[data-chat-input]').exists()).toBe(false)
    await wrapper.setProps({ session: { id: 'stopped-draft', phase: 'Running' } })
    await flushPromises()
    expect(wrapper.get('[data-chat-input]').element.value).toBe('Unsent task')
    wrapper.unmount()
  })

  it('hides the composer for read-only viewers', async () => {
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Running' }, readonly: true } })
    await flushPromises()
    expect(wrapper.find('[data-chat-input]').exists()).toBe(false)
  })
  it('keeps shared writable chat text while withholding authenticated upload controls', async () => {
    const wrapper = mount(WorkspaceStream, { props: {
      session: { id: 's1', phase: 'Running' }, sharedToken: 'share-token'
    } })
    await flushPromises()
    expect(wrapper.find('[data-chat-attach]').exists()).toBe(false)
    await wrapper.get('[data-chat-input]').setValue('shared message')
    await wrapper.get('[data-chat-send]').trigger('click')
    expect(mocks.sockets[0].sent[0]).toMatchObject({ type: 'chat', text: 'shared message' })
  })

  it('shows only complete browser typing confirmations from the corresponding stream block', async () => {
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Running', agent: 'Claude' } } })
    await flushPromises()
    const reply = JSON.stringify({ typed: 'e1-1', secret: 'login', site: 'https://example.com' })
    const send = (type, content) => mocks.sockets[0].onmessage({ data: line({ type, message: { content } }) })
    send('assistant', ['browser_snapshot', 'browser_type', 'browser_type'].map((name, i) =>
      ({ type: 'tool_use', id: 'call_' + i, name, input: {} })))
    send('user', [reply, 'page: ' + reply, reply].map((content, i) =>
      ({ type: 'tool_result', tool_use_id: 'call_' + i, content })))
    await flushPromises()
    expect(wrapper.findAll('[data-typed-secret]')).toHaveLength(1)
    expect(wrapper.text()).not.toContain('call_2')
    wrapper.unmount()
  })

  it('renders the modern streaming activity and quotes a response without submitting IME input', async () => {
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Running', agent: 'Claude' } } })
    await flushPromises()
    mocks.sockets[0].onmessage({ data: line({ type: 'assistant', message: { id: 'm1', content: [
      { type: 'text', text: 'Use this approach' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }
    ] } }) })
    await flushPromises()
    expect(wrapper.get('[data-work-log]').text()).toContain('Bash')
    await wrapper.get('[aria-label="Quote message"]').trigger('click')
    expect(wrapper.get('textarea').element.value).toBe('> Use this approach\n\n')
    await wrapper.get('textarea').trigger('keydown', { key: 'Enter', isComposing: true })
    expect(mocks.sockets[0].sent).toEqual([])
    wrapper.unmount()
  })

  // Leaving closed the only socket the answer comes on: delivered, the message was still a draft.
  describe('left before the delivery is confirmed', () => {
    async function sendAndLeave() {
      const session = { id: 's1', phase: 'Running' }
      const first = mount(WorkspaceStream, { props: { session } })
      await flushPromises()
      const file = new File([new Uint8Array(12)], 'shot.png', { type: 'image/png', lastModified: 1 })
      await first.get('[data-chat-input]').trigger('paste', { clipboardData: { files: [file] } })
      await flushPromises()
      await first.get('[data-chat-input]').setValue('Look at this ')
      await first.get('[data-chat-send]').trigger('click')
      first.unmount()
      const [socket] = mocks.sockets
      return { socket, id: socket.sent[0].clientTurnId, open: async () => { const next = mount(WorkspaceStream, { props: { session } }); await flushPromises(); return next } }
    }
    const answer = (socket, event) => socket.onmessage({ data: line({ type: 'agenthub', ...event }) })

    it('a delivered message does not come back', async () => {
      const { socket, id, open } = await sendAndLeave()
      expect(socket.closed).toBeUndefined()
      answer(socket, { subtype: 'chat_delivered', clientTurnId: id })
      expect(socket.closed).toBe(true)
      const again = await open()
      expect(again.get('textarea').element.value).toBe('')
      expect(again.find('[data-attachment]').exists()).toBe(false)
      again.unmount()
    })

    it('cannot be sent again while it is on its way, and is cleared once it arrives', async () => {
      const { socket, id, open } = await sendAndLeave()
      const again = await open()
      expect(again.get('[data-chat-send]').attributes('disabled')).toBeDefined()
      expect(again.get('[data-chat-send]').attributes('aria-label')).toBe('Sending…')
      answer(socket, { subtype: 'chat_delivered', clientTurnId: id })
      await flushPromises()
      expect(again.get('textarea').element.value).toBe('')
      expect(again.find('[data-attachment]').exists()).toBe(false)
      expect(mocks.sockets[1].sent).toEqual([])
      again.unmount()
    })

    it('a refused or unanswered message stays, with the reason', async () => {
      const refused = await sendAndLeave()
      answer(refused.socket, { subtype: 'error', code: 'runtime_updating', clientTurnId: refused.id })
      let again = await refused.open()
      expect(again.get('textarea').element.value).toBe('Look at this ')
      expect(again.findAll('[data-attachment]')).toHaveLength(1)
      expect(again.get('[role=alert]').text()).toContain('could not be delivered')
      again.unmount()

      mocks.sockets.length = 0
      draftAttachments.clear()
      const lost = await sendAndLeave()
      lost.socket.onclose()
      again = await lost.open()
      expect(again.get('textarea').element.value).toBe('Look at this ')
      expect(again.get('[role=alert]').text()).toContain('before delivery was confirmed')
      expect(again.get('[data-chat-send]').attributes('disabled')).toBeUndefined()
      again.unmount()
    })

    it('stops waiting after a while', async () => {
      vi.useFakeTimers()
      try {
        const { socket } = await sendAndLeave()
        vi.advanceTimersByTime(120000)
        expect(socket.closed).toBe(true)
        expect(sending.has('s1')).toBe(false)
      } finally { vi.useRealTimers() }
    })
  })

  it('keeps an unconfirmed draft after disconnect and isolates drafts when switching sessions', async () => {
    const wrapper = mount(WorkspaceStream, { props: { session: { id: 's1', phase: 'Running' } } })
    await flushPromises()
    await wrapper.get('textarea').setValue('First draft')
    await wrapper.get('[data-chat-send]').trigger('click')
    mocks.sockets[0].onclose()
    await flushPromises()
    expect(wrapper.get('[data-chat-send]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[role=alert]').text()).toContain('before delivery was confirmed')
    await wrapper.setProps({ session: { id: 's2', phase: 'Running' } })
    await flushPromises()
    expect(wrapper.get('textarea').element.value).toBe('')
    await wrapper.get('textarea').setValue('Second draft')
    await wrapper.setProps({ session: { id: 's1', phase: 'Running' } })
    await flushPromises()
    expect(wrapper.get('textarea').element.value).toBe('First draft')
    wrapper.unmount()
  })
})
