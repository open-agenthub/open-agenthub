// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../../api.js'
import { browserInput, inputUnavailable, pauseDetector, serverInput } from './input.js'

beforeEach(() => vi.useFakeTimers())
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete window.webkitSpeechRecognition })
const run = (detect, level, ms) => { let state; for (let i = 0; i < ms / 50; i++) state = detect(level); return state }

it('finds the pause after speech, in a quiet room and beside a fan', () => {
  for (const noise of [0.001, 0.02]) {
    const detect = pauseDetector()
    run(detect, noise, 1000)
    expect(run(detect, 0.15, 800)).toMatchObject({ spoke: true, ended: false })
    // Between words.
    expect(run(detect, noise, 700).ended).toBe(false)
    run(detect, 0.15, 500)
    expect(run(detect, noise, 1900).ended).toBe(true)
  }
})
it('takes a click for no speech, and a steady noise for none in the end', () => {
  const detect = pauseDetector()
  detect(0.4)
  expect(run(detect, 0.001, 3000)).toMatchObject({ spoke: false, ended: false })
})

let recognition
function stubRecognition() {
  window.webkitSpeechRecognition = class { constructor() { recognition = this } start(track) { this.track = track; this.started = true } stop() { this.onend() } abort() {} }
}
const results = (...texts) => ({ results: texts.map(transcript => [{ transcript }]) })

it('shows words as they come and returns them at the end, also without Safari’s final flag', async () => {
  stubRecognition()
  const partial = vi.fn()
  const heard = browserInput().listen({ language: 'de-DE', onPartial: partial })
  expect(recognition).toMatchObject({ lang: 'de-DE', interimResults: true, started: true })
  recognition.onstart()
  recognition.onresult(results('Starte'))
  recognition.onresult(results('Starte die', ' Tests '))
  recognition.onend()
  expect(await heard).toBe('Starte die Tests')
  expect(partial).toHaveBeenLastCalledWith('Starte die Tests')
})
it('tells silence, refusal and a service without connection apart', async () => {
  stubRecognition()
  for (const [error, expected] of [['no-speech', { silent: true, final: false }], ['not-allowed', { silent: false, final: true }], ['network', { silent: false, final: false }]]) {
    const heard = browserInput().listen({ language: 'en' })
    recognition.onerror({ error })
    recognition.onend()
    await expect(heard).rejects.toMatchObject(expected)
  }
})
it('retries a default input the browser cannot open once, with the site’s own microphone', async () => {
  stubRecognition()
  const stop = vi.fn(), track = { stop }
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track], getAudioTracks: () => [track] })) } })
  const heard = browserInput().listen({ language: 'en' })
  recognition.onerror({ error: 'audio-capture' })
  recognition.onend()
  await vi.advanceTimersByTimeAsync(0)
  expect(recognition.track).toBe(track)
  recognition.onresult(results('hi'))
  recognition.onend()
  expect(await heard).toBe('hi')
  expect(stop).toHaveBeenCalled()
})
it('ignores what a cancelled recognition still reports', async () => {
  stubRecognition()
  const controller = new AbortController(), partial = vi.fn()
  const heard = browserInput().listen({ language: 'en', signal: controller.signal, onPartial: partial })
  controller.abort()
  await expect(heard).rejects.toMatchObject({ name: 'AbortError' })
  expect(recognition.onresult).toBeNull()
})

function stubRecorder({ levels = () => 0, denied } = {}) {
  const track = { stop: vi.fn(), addEventListener: vi.fn() }
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: denied ? vi.fn().mockRejectedValue(Object.assign(new Error(), { name: 'NotAllowedError' }))
    : vi.fn(async () => ({ getTracks: () => [track], getAudioTracks: () => [track] })) } })
  vi.stubGlobal('MediaRecorder', window.MediaRecorder = class {
    static isTypeSupported(type) { return type === 'audio/webm' }
    state = 'inactive'
    start() { this.state = 'recording' }
    stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['a']) }); this.onstop?.() }
  })
  window.AudioContext = class {
    resume() { return Promise.resolve() } close() { return Promise.resolve() }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createAnalyser() { return { getFloatTimeDomainData: samples => samples.fill(levels()) } }
  }
  return track
}
it('records until the pause, sends it in the chosen language and lets the microphone go', async () => {
  let level = 0.001
  const track = stubRecorder({ levels: () => level })
  const transcribe = vi.spyOn(api, 'transcribe').mockResolvedValue(' Bitte testen ')
  const input = serverInput()
  input.prepare()
  const onEnd = vi.fn()
  const heard = input.listen({ language: 'de-DE', onEnd })
  await vi.advanceTimersByTimeAsync(500)
  level = 0.2
  await vi.advanceTimersByTimeAsync(1000)
  expect(transcribe).not.toHaveBeenCalled()
  level = 0.001
  await vi.advanceTimersByTimeAsync(2000)
  expect(await heard).toBe('Bitte testen')
  expect(transcribe.mock.calls[0][2]).toBe('de-DE')
  expect(track.stop).toHaveBeenCalled()
  expect(onEnd).toHaveBeenCalledOnce()
})
it('sends no recording in which nobody spoke', async () => {
  stubRecorder({ levels: () => 0.001 })
  const transcribe = vi.spyOn(api, 'transcribe')
  const input = serverInput()
  input.prepare()
  const heard = expect(input.listen({ language: 'en' })).rejects.toMatchObject({ silent: true })
  await vi.advanceTimersByTimeAsync(10000)
  await heard
  expect(transcribe).not.toHaveBeenCalled()
})
it('reports a refused and an unplugged microphone', async () => {
  stubRecorder({ denied: true })
  await expect(serverInput().listen({ language: 'en' })).rejects.toMatchObject({ final: true })
  const track = stubRecorder()
  const heard = expect(serverInput().listen({ language: 'en' })).rejects.toThrow('disconnected')
  await vi.advanceTimersByTimeAsync(0)
  track.addEventListener.mock.calls[0][1]()
  await heard
})
it('names why there is no microphone', () => {
  expect(inputUnavailable('hub', { isSecureContext: false })).toMatch(/HTTPS/)
  expect(inputUnavailable('browser', {})).toMatch(/does not support speech recognition/)
  expect(inputUnavailable('hub', { document: { permissionsPolicy: { allowsFeature: () => false } } })).toMatch(/page policy/)
})

it('hands over words from before an error as cut off, never as finished', async () => {
  stubRecognition()
  const heard = browserInput().listen({ language: 'en' })
  recognition.onstart()
  recognition.onresult(results('Delete the'))
  recognition.onerror({ error: 'network' })
  recognition.onend()
  await expect(heard).rejects.toMatchObject({ heard: 'Delete the', silent: false })
})
it('closes the browser\u2019s recognition at once and keeps the words so far', async () => {
  stubRecognition()
  const abort = vi.fn()
  const input = browserInput()
  const heard = input.listen({ language: 'en' })
  recognition.abort = abort
  recognition.onstart()
  recognition.onresult(results('Half a'))
  input.suspend()
  expect(abort).toHaveBeenCalledOnce()
  await expect(heard).rejects.toMatchObject({ heard: 'Half a', silent: true })
})
it('lets the microphone go at once and still transcribes what was recorded', async () => {
  let level = 0.001
  const track = stubRecorder({ levels: () => level })
  vi.spyOn(api, 'transcribe').mockResolvedValue('So far')
  const input = serverInput()
  input.prepare()
  const heard = input.listen({ language: 'en' })
  await vi.advanceTimersByTimeAsync(500)
  level = 0.2
  await vi.advanceTimersByTimeAsync(500)
  input.suspend()
  expect(track.stop).toHaveBeenCalled()
  expect(await heard).toBe('So far')
})
it('gives up while the browser still asks for the microphone, and releases it when it comes', async () => {
  const track = stubRecorder()
  const input = serverInput()
  const heard = expect(input.listen({ language: 'en' })).rejects.toMatchObject({ silent: true })
  input.suspend()
  await heard
  await vi.advanceTimersByTimeAsync(0)
  expect(track.stop).toHaveBeenCalled()
})

it('says that the service is broken, not the person, when recognition never starts or has no connection', async () => {
  stubRecognition()
  for (const error of [undefined, 'network', 'service-not-allowed', 'language-not-supported']) {
    const heard = browserInput().listen({ language: 'en' })
    if (error) { recognition.onstart(); recognition.onerror({ error }) }
    recognition.onend()
    await expect(heard).rejects.toMatchObject({ service: true, silent: false })
  }
  const heard = browserInput().listen({ language: 'en' })
  recognition.onstart()
  recognition.onend()
  await expect(heard).rejects.toMatchObject({ service: false, silent: true })
})

it('lets the browser\u2019s own track go when speech ends, not when the service is done', async () => {
  stubRecognition()
  const stop = vi.fn(), track = { stop }
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track], getAudioTracks: () => [track] })) } })
  browserInput().listen({ language: 'en' }).catch(() => {})
  recognition.onerror({ error: 'audio-capture' }); recognition.onend()
  await vi.advanceTimersByTimeAsync(0)
  recognition.onspeechend()
  expect(stop).toHaveBeenCalled()
})
it('opens nothing it may not, also when the permission comes late', async () => {
  stubRecognition()
  const track = { stop: vi.fn() }
  let grant
  const getUserMedia = vi.fn(() => new Promise(resolve => { grant = () => resolve({ getTracks: () => [track], getAudioTracks: () => [track] }) }))
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('MediaRecorder', window.MediaRecorder = class { static isTypeSupported() { return true } start() { throw new Error('must not record') } })
  let allowed = false
  const may = () => allowed
  recognition = null
  await expect(browserInput().listen({ language: 'en', may })).rejects.toMatchObject({ silent: true })
  expect(recognition).toBeNull()
  await expect(serverInput().listen({ language: 'en', may })).rejects.toMatchObject({ silent: true })
  expect(getUserMedia).not.toHaveBeenCalled()
  allowed = true
  for (const input of [browserInput(), serverInput()]) {
    track.stop.mockClear()
    const heard = expect(input.listen({ language: 'en', may })).rejects.toMatchObject({ silent: true })
    if (getUserMedia.mock.calls.length === 0) { recognition.onerror({ error: 'audio-capture' }); recognition.onend() }
    allowed = false
    grant()
    await heard
    expect(track.stop).toHaveBeenCalled()
    allowed = true
  }
})
it('marks what the 45 second limit cut off, in both sources', async () => {
  stubRecognition()
  let heard = expect(browserInput().listen({ language: 'en' })).rejects.toMatchObject({ heard: 'and then', message: expect.stringContaining('45 seconds') })
  recognition.onstart()
  recognition.onresult(results('and then'))
  await vi.advanceTimersByTimeAsync(45000)
  await heard
  // Speech with its dips, for longer than one recording may be.
  let i = 0
  stubRecorder({ levels: () => ++i % 16 < 12 ? 0.2 : 0.001 })
  vi.spyOn(api, 'transcribe').mockResolvedValue('and so on')
  const input = serverInput()
  input.prepare()
  heard = expect(input.listen({ language: 'en' })).rejects.toMatchObject({ heard: 'and so on', message: expect.stringContaining('45 seconds') })
  await vi.advanceTimersByTimeAsync(46000)
  await heard
})
