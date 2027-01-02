// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { config } from '../../auth.js'
import WorkspaceComposer from '../../components/workspace/WorkspaceComposer.vue'
import { createConversation } from './conversation.js'
import { judge } from './judge.js'
import { giveUp, resetSources, speechSources } from './sources.js'

// Every way the browser's recognition can end without words: [form, how, kind, may the hub be asked?]
const thrown = name => ({ throws: Object.assign(new Error(name), { name }) })
const FORMS = [
  ['throws NotAllowedError', thrown('NotAllowedError'), 'refused', false],
  ['throws SecurityError', thrown('SecurityError'), 'refused', false],
  ['throws PermissionDeniedError', thrown('PermissionDeniedError'), 'refused', false],
  ['event not-allowed', { error: 'not-allowed' }, 'refused', false],
  ['event not-allowed after its start', { started: true, error: 'not-allowed' }, 'refused', false],
  ['throws NotFoundError', thrown('NotFoundError'), 'no-device', false],
  ['throws NotReadableError', thrown('NotReadableError'), 'no-device', false],
  ['event no-speech', { started: true, error: 'no-speech' }, 'silence', false],
  ['event aborted', { started: true, error: 'aborted' }, 'silence', false],
  ['ends after its start', { started: true }, 'silence', false],
  ['never answers', { silentFor: 30000 }, 'no-answer', false],
  ['ends without a start', {}, 'no-service', true],
  ['throws InvalidStateError', thrown('InvalidStateError'), 'failed', true],
  ['throws something without a name', { throws: new Error('x') }, 'failed', true],
  ['throws a string', { throws: 'broken' }, 'failed', true],
  ['event network', { started: true, error: 'network' }, 'failed', true],
  ['event network before its start', { error: 'network' }, 'failed', true],
  ['event service-not-allowed', { error: 'service-not-allowed' }, 'failed', true],
  ['event language-not-supported', { error: 'language-not-supported' }, 'failed', true],
  ['event bad-grammar', { started: true, error: 'bad-grammar' }, 'failed', true],
  ['an event nobody has heard of', { started: true, error: 'new-error' }, 'failed', true]
]
let attempts, getUserMedia, how
beforeEach(() => {
  vi.useFakeTimers()
  attempts = 0
  getUserMedia = vi.fn(() => new Promise(() => {}))
  vi.stubGlobal('navigator', { language: 'en-US', languages: ['en-US'], mediaDevices: { getUserMedia } })
  vi.stubGlobal('MediaRecorder', window.MediaRecorder = class { static isTypeSupported() { return true } })
  for (const mode of ['browser', 'hub']) sessionStorage.setItem('agenthub.dictationNotice.' + mode, 'accepted')
  window.webkitSpeechRecognition = class {
    start() {
      attempts += 1
      if ('throws' in how) throw how.throws
      if (how.silentFor) return
      queueMicrotask(() => { if (how.started) this.onstart?.(); if (how.error) this.onerror?.({ error: how.error }); this.onend?.() })
    }
    stop() {} abort() {}
  }
  config.dictationSources = ['browser', 'hub']
  resetSources()
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); config.dictationSources = []; resetSources(); sessionStorage.clear(); delete window.webkitSpeechRecognition; delete window.MediaRecorder })

const settle = async () => { await vi.advanceTimersByTimeAsync(how.silentFor || 0); await flushPromises() }

describe.each(FORMS)('recognition that %s', (_, form, kind, moves) => {
  beforeEach(() => { how = form })

  it('is judged once', () => {
    expect(judge({ error: form.throws ?? form.error, started: form.started, timedOut: !!form.silentFor })).toEqual({ kind, moves })
  })

  it('dictation follows the judgement', async () => {
    const wrapper = mount({ components: { WorkspaceComposer }, setup: () => ({ speechSources }),
      template: '<WorkspaceComposer session-id="one" enabled :dictation="speechSources[0]" />' }, { attachTo: document.body })
    await wrapper.get('.voice-input').trigger('click')
    await settle()
    expect(attempts).toBe(1)
    expect(speechSources.value).toEqual(moves ? ['hub'] : ['browser', 'hub'])
    // Moving on is no permission: the hub's button waits to be pressed.
    expect(getUserMedia).not.toHaveBeenCalled()
    expect(wrapper.get('.voice-input + [role=status]').text()).toMatch(moves ? /now goes through this hub/ : /./)
    if (kind === 'refused') expect(wrapper.get('.voice-input + [role=status]').text()).toMatch(/access denied/)
    if (moves) {
      await wrapper.get('.voice-input').trigger('click')
      expect([attempts, getUserMedia.mock.calls.length]).toEqual([1, 1])
    }
    wrapper.unmount()
  })

  it('conversation mode follows it too', async () => {
    sessionStorage.setItem('agenthub.conversationNotice.browser+hub', 'accepted')
    const conversation = createConversation({ sources: speechSources.value.slice(), onSwitch: giveUp, send: vi.fn(), toDraft: vi.fn(), output: { prepare() {}, stop() {} }, channel: null })
    conversation.start()
    await settle()
    // Silence and an unanswered question are tried again with the same place; a refusal ends the mode.
    expect(getUserMedia).toHaveBeenCalledTimes(moves ? 1 : 0)
    expect(conversation.state.source).toBe(moves ? 'hub' : 'browser')
    if (kind === 'refused') expect(conversation.state).toMatchObject({ on: false, note: expect.stringMatching(/access denied/) })
    if (moves) expect(attempts).toBe(1)
    conversation.dispose()
  })
})

it('names words from before an error as cut, and keeps the judgement about the place', () => {
  expect(judge({ error: 'network', started: true, heard: 'Delete the' })).toEqual({ kind: 'cut', moves: true })
  expect(judge({ error: 'not-allowed', started: true, heard: 'Delete the' })).toEqual({ kind: 'cut', moves: false })
  expect(judge({ started: true, heard: 'Done' })).toEqual({ kind: 'heard', moves: false })
})

it('asks for no microphone the next place could not use', async () => {
  how = { started: true, error: 'network' }
  delete window.MediaRecorder
  vi.stubGlobal('MediaRecorder', undefined)
  expect(speechSources.value).toEqual(['browser'])
  expect(giveUp('browser')).toBe(false)
  // Also when it became unusable only after the mode had begun with both.
  sessionStorage.setItem('agenthub.conversationNotice.browser+hub', 'accepted')
  const onSwitch = vi.fn()
  const conversation = createConversation({ sources: ['browser', 'hub'], onSwitch, send: vi.fn(), toDraft: vi.fn(), output: { prepare() {}, stop() {} }, channel: null })
  conversation.start()
  await settle()
  expect(getUserMedia).not.toHaveBeenCalled()
  expect(onSwitch).not.toHaveBeenCalled()
  expect(conversation.state.note).toMatch(/could not reach its speech service/)
  conversation.dispose()
})
