// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { api } from '../../api.js'
import { sendErrors, sending, workspaceDrafts, workspaceQueues } from '../../lib/session-drafts.js'
import WorkspaceComposer from './WorkspaceComposer.vue'

let wrapper
afterEach(() => {
  wrapper.unmount()
  sessionStorage.clear()
  workspaceDrafts.clear()
  sending.clear()
  sendErrors.clear()
  workspaceQueues.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function setup(dictation = 'hub') {
  const stop = vi.fn()
  const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('MediaRecorder', class {
    static isTypeSupported(type) { return type === 'audio/mp4' }
    start() {}
    stop() {
      this.ondataavailable({ data: new Blob(['audio']) })
      this.onstop()
    }
  })

  const send = vi.fn()
  wrapper = mount(WorkspaceComposer, { props: { sessionId: 'one', queueable: true, dictation, send } })
  const click = async (accept = true) => {
    await wrapper.get('.voice-input').trigger('click')
    const dialog = document.querySelector('dialog[open]')
    const notice = dialog?.textContent
    dialog?.querySelector(accept ? '[type=submit]' : '[type=button]').click()
    await flushPromises()
    return notice
  }
  return { send, click, stop, getUserMedia }
}

it('hides the recorder by default and requires consent before microphone permission', async () => {
  const { click, getUserMedia } = setup('off')
  expect(wrapper.find('.voice-input').exists()).toBe(false)
  await wrapper.setProps({ dictation: 'hub' })
  await click(false)
  expect(getUserMedia).not.toHaveBeenCalled()
})

it('preserves edits and never queues a transcript during startup', async () => {
  const { click, send, stop } = setup()
  const result = Promise.withResolvers()
  vi.spyOn(api, 'transcribe').mockReturnValue(result.promise)
  await click()
  await click()
  expect(stop).toHaveBeenCalled()
  await wrapper.get('textarea').setValue('edited')
  await wrapper.get('form').trigger('submit')
  result.resolve(' words ')
  await flushPromises()
  expect(wrapper.get('textarea').element.value).toBe('edited words')
  await wrapper.setProps({ enabled: true })
  expect(send).not.toHaveBeenCalled()
  expect(wrapper.find('[data-queued-message]').exists()).toBe(false)
})

it('discards late results after a session change', async () => {
  const { click } = setup()
  const result = Promise.withResolvers()
  const request = vi.spyOn(api, 'transcribe').mockReturnValue(result.promise)
  await click()
  await click()
  await wrapper.setProps({ sessionId: 'two' })
  expect(request.mock.calls[0][1].aborted).toBe(true)
  result.resolve('old words')
  await flushPromises()
  expect(wrapper.get('textarea').element.value).toBe('')
})

it('releases a microphone granted after cancellation without uploading', async () => {
  const { click, getUserMedia, stop } = setup()
  const permission = Promise.withResolvers()
  getUserMedia.mockReturnValue(permission.promise)
  const request = vi.spyOn(api, 'transcribe')
  await click()
  await click()
  permission.resolve({ getTracks: () => [{ stop }] })
  await flushPromises()
  expect(stop).toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

it('requires browser-specific consent, uses the browser locale and ignores late speech events', async () => {
  let recognition
  vi.stubGlobal('SpeechRecognition', class {
    start() { recognition = this; this.onstart() }
    abort() {}
  })
  vi.stubGlobal('isSecureContext', true)
  const { click, getUserMedia, send } = setup('browser')
  Object.assign(navigator, { language: 'de-DE' })
  expect(await click(false)).toContain("browser's speech service")
  expect(recognition).toBeUndefined()
  await click()
  expect(recognition.lang).toBe('de-DE')
  const result = { results: [{ isFinal: true, 0: { transcript: 'Entwurf' } }] }
  recognition.onresult(result)
  recognition.onresult(result)
  recognition.onend()
  await flushPromises()
  expect(wrapper.get('textarea').element.value).toBe('Entwurf')
  expect(getUserMedia).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

function browserSetup() {
  const attempts = []
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('SpeechRecognition', class {
    start(track) {
      this.track = track
      attempts.push(this)
      this.onstart()
    }
    abort() {}
  })
  return { ...setup('browser'), attempts }
}

it.each([
  ['not-allowed', 'Microphone access denied'],
  ['network', 'could not reach its speech service'],
  ['service-not-allowed', 'blocks its speech service'],
  ['no-speech', 'No speech detected'],
  ['language-not-supported', 'browser language'],
  ['aborted', 'interrupted'],
  ['other', 'Speech recognition failed']
])('keeps the %s diagnosis through the final end event', async (error, reason) => {
  const { click, attempts, getUserMedia } = browserSetup()
  await click()
  attempts[0].onerror({ error })
  attempts[0].onend()
  await flushPromises()
  expect(wrapper.text()).toContain(reason)
  expect(wrapper.get('.voice-input').element.disabled).toBe(error === 'service-not-allowed')
  expect(getUserMedia).not.toHaveBeenCalled()
})

it('retries capture once with a live track and releases it on failure', async () => {
  const { click, attempts, getUserMedia, stop } = browserSetup()
  const track = { stop }
  getUserMedia.mockResolvedValue({ getAudioTracks: () => [track], getTracks: () => [track] })
  await click()
  attempts[0].onerror({ error: 'audio-capture' })
  attempts[0].onend?.()
  await flushPromises()
  expect(attempts[1].track).toBe(track)
  attempts[1].onerror({ error: 'audio-capture' })
  await flushPromises()
  expect(wrapper.text()).toContain('Could not capture audio')
  expect(getUserMedia).toHaveBeenCalledTimes(1)
  expect(stop).toHaveBeenCalledOnce()
})

it('discards late site capture after cancelling the retry', async () => {
  const { click, attempts, getUserMedia, stop } = browserSetup()
  const permission = Promise.withResolvers()
  getUserMedia.mockReturnValue(permission.promise)
  await click()
  attempts[0].onerror({ error: 'audio-capture' })
  await click()
  permission.resolve({ getTracks: () => [{ stop }] })
  await flushPromises()
  expect(stop).toHaveBeenCalledOnce()
  expect(attempts).toHaveLength(1)
})

it('explains missing recognition before asking for consent', () => {
  vi.stubGlobal('isSecureContext', true)
  setup('browser')
  expect(wrapper.get('.voice-input').element.disabled).toBe(true)
  expect(wrapper.text()).toContain('does not support speech recognition')
  expect(document.querySelector('dialog[open]')).toBeNull()
})
